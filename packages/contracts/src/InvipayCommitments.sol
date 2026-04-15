// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IVerifier} from "./IVerifier.sol";

/// @dev Minimal ERC-20 surface needed by this contract.
interface IERC20Min {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title  InvipayCommitments
/// @notice Unified Phase 1 contract: locks cNGN, records Poseidon commitment leaves,
///         tracks a 30-slot ring buffer of Merkle roots submitted by the off-chain indexer,
///         and settles payments on ZK receipt proofs or credit-batch attestations.
///
/// Architecture overview
/// ─────────────────────
/// 1. Sender calls `recordPayment` → cNGN locked, leaf commitment stored, PaymentRecorded emitted.
/// 2. Off-chain indexer adds the leaf to its Poseidon Merkle tree and calls `submitRoot`.
/// 3. Recipient fetches a Merkle path from the indexer, generates a ZK proof (Barretenberg),
///    and calls `verifyReceipt` (individual receipt) or `consumeAttestation` (credit batch).
/// 4. On success, cNGN is released to the recipient (or to offrampTarget for atomic Naira payout).
///
/// Ring buffer (30 slots)
/// ──────────────────────
/// Roots are stored in a circular buffer so provers can settle against any of the 30 most recent
/// roots. When a slot is overwritten, the evicted root is removed from the `knownRoots` set,
/// so proofs generated against very old roots eventually expire. The window is ~30 indexer
/// tick intervals (configurable in the indexer; target: ~30 minutes in production).
///
/// Privacy
/// ───────
/// The commitment (Poseidon hash of the preimage) is public; the preimage is private.
/// ZK receipt proofs selectively disclose amount bounds and a time window.
/// Credit-batch proofs attest that aggregate inflow exceeded a threshold.
///
/// Phase gate
/// ──────────
/// `receiptVerifier` and `creditVerifier` are swappable. For Phase 0–1 use DevelopmentVerifier
/// (always returns true). Replace with Barretenberg-generated verifiers before mainnet.
contract InvipayCommitments is Ownable2Step {
    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------

    enum PaymentState { Pending, Settled, Cancelled }

    struct PaymentRecord {
        address sender;
        address recipient;
        uint256 amount;        // cNGN units (18-decimal ERC-20)
        address offrampTarget; // address(0) = send directly to recipient wallet
        PaymentState state;
    }

    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------

    uint32 public constant ROOT_HISTORY_SIZE = 30;

    // -------------------------------------------------------------------------
    // State — payment storage
    // -------------------------------------------------------------------------

    IERC20Min public immutable cNGN;

    /// @dev Indexed by leaf position in the off-chain Merkle tree.
    mapping(uint256 => PaymentRecord) public payments;

    /// @dev The Poseidon commitment hash stored at each leaf position.
    mapping(uint256 => bytes32) public leaves;

    uint256 public nextLeafIndex;

    // -------------------------------------------------------------------------
    // State — Merkle root ring buffer
    // -------------------------------------------------------------------------

    bytes32[ROOT_HISTORY_SIZE] public roots;
    uint32  public currentRootIndex;
    mapping(bytes32 => bool) public knownRoots;

    // -------------------------------------------------------------------------
    // State — nullifiers + verifiers
    // -------------------------------------------------------------------------

    mapping(bytes32 => bool) public nullifiers;

    IVerifier public receiptVerifier;
    IVerifier public creditVerifier;

    // -------------------------------------------------------------------------
    // State — access control
    // -------------------------------------------------------------------------

    /// @dev The off-chain indexer address that is allowed to submit Merkle roots.
    address public rootOracle;

    /// @dev Simple reentrancy guard.
    uint256 private _locked;

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------

    event PaymentRecorded(
        uint256 indexed leafIndex,
        bytes32 indexed commitment,
        address indexed sender,
        address recipient,
        uint256 amount,
        address offrampTarget
    );
    event RootSubmitted(uint32 indexed slot, bytes32 root);
    event ReceiptVerified(uint256 indexed leafIndex, bytes32 nullifier, address destination);
    event AttestationConsumed(bytes32 indexed nullifier);
    event PaymentCancelled(uint256 indexed leafIndex);
    event ReceiptVerifierUpdated(address newVerifier);
    event CreditVerifierUpdated(address newVerifier);
    event RootOracleUpdated(address newOracle);

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------

    error Reentrancy();
    error ZeroAmount();
    error NotOracle();
    error UnknownRoot(bytes32 root);
    error NullifierUsed(bytes32 nullifier);
    error ProofInvalid();
    error NotPending(uint256 leafIndex);
    error NotSender(uint256 leafIndex);
    error TransferFailed();

    // -------------------------------------------------------------------------
    // Modifiers
    // -------------------------------------------------------------------------

    modifier nonReentrant() {
        if (_locked != 0) revert Reentrancy();
        _locked = 1;
        _;
        _locked = 0;
    }

    modifier onlyOracle() {
        if (msg.sender != rootOracle) revert NotOracle();
        _;
    }

    // -------------------------------------------------------------------------
    // Constructor
    // -------------------------------------------------------------------------

    constructor(
        address _cNGN,
        address _receiptVerifier,
        address _creditVerifier,
        address _oracle
    ) Ownable(msg.sender) {
        cNGN            = IERC20Min(_cNGN);
        receiptVerifier = IVerifier(_receiptVerifier);
        creditVerifier  = IVerifier(_creditVerifier);
        rootOracle      = _oracle;
        // Slot 0 is reserved for the initial state (zero value, not a valid root).
        // The ring buffer starts effectively empty; provers must wait for the first submitRoot.
        currentRootIndex = ROOT_HISTORY_SIZE - 1; // first submitRoot will wrap to slot 0
    }

    // -------------------------------------------------------------------------
    // Core — payment recording
    // -------------------------------------------------------------------------

    /// @notice Lock cNGN and register a Poseidon commitment leaf.
    /// @param  recipient      Address entitled to claim the funds after proof.
    /// @param  amount         cNGN amount (must be pre-approved on the token).
    /// @param  commitment     Poseidon hash of (sender_id, recipient_id, amount, timestamp, salt).
    ///                        Computed off-chain by the sender using the zk-sdk.
    /// @param  offrampTarget  If non-zero, settled cNGN is forwarded here (e.g. OfframpRouter)
    ///                        instead of the recipient's wallet.
    /// @return leafIndex      Position of this commitment in the Merkle tree.
    function recordPayment(
        address recipient,
        uint256 amount,
        bytes32 commitment,
        address offrampTarget
    ) external nonReentrant returns (uint256 leafIndex) {
        if (amount == 0) revert ZeroAmount();
        _safeTransferFrom(address(cNGN), msg.sender, address(this), amount);

        leafIndex = nextLeafIndex++;
        payments[leafIndex] = PaymentRecord({
            sender:        msg.sender,
            recipient:     recipient,
            amount:        amount,
            offrampTarget: offrampTarget,
            state:         PaymentState.Pending
        });
        leaves[leafIndex] = commitment;

        emit PaymentRecorded(leafIndex, commitment, msg.sender, recipient, amount, offrampTarget);
    }

    /// @notice Cancel a pending payment and return cNGN to the sender.
    ///         Only the original sender may cancel, and only while the payment is Pending.
    /// @dev    A time-lock (e.g. 72 h) should be enforced in a production upgrade.
    function cancelPayment(uint256 leafIndex) external nonReentrant {
        PaymentRecord storage p = payments[leafIndex];
        if (p.state != PaymentState.Pending) revert NotPending(leafIndex);
        if (p.sender != msg.sender) revert NotSender(leafIndex);

        p.state = PaymentState.Cancelled;
        _safeTransfer(address(cNGN), p.sender, p.amount);

        emit PaymentCancelled(leafIndex);
    }

    // -------------------------------------------------------------------------
    // Core — Merkle root oracle
    // -------------------------------------------------------------------------

    /// @notice Submit a new Poseidon Merkle root computed by the off-chain indexer.
    ///         The ring buffer has ROOT_HISTORY_SIZE (30) slots. When a slot is
    ///         overwritten, the evicted root is removed from the known set, expiring
    ///         proofs that reference it.
    function submitRoot(bytes32 root) external onlyOracle {
        uint32 newIndex = uint32((uint256(currentRootIndex) + 1) % ROOT_HISTORY_SIZE);

        // Evict the root being overwritten (if any).
        bytes32 evicted = roots[newIndex];
        if (evicted != bytes32(0)) {
            knownRoots[evicted] = false;
        }

        roots[newIndex]    = root;
        knownRoots[root]   = true;
        currentRootIndex   = newIndex;

        emit RootSubmitted(newIndex, root);
    }

    /// @notice Returns the most recently submitted Merkle root.
    function currentRoot() external view returns (bytes32) {
        return roots[currentRootIndex];
    }

    /// @notice True iff `root` is one of the 30 most recent submitted roots.
    function isKnownRoot(bytes32 root) external view returns (bool) {
        return knownRoots[root];
    }

    // -------------------------------------------------------------------------
    // Core — settlement
    // -------------------------------------------------------------------------

    /// @notice Settle a pending payment by presenting a valid ZK receipt proof.
    /// @param  leafIndex    Index of the payment leaf in the Merkle tree.
    /// @param  nullifier    One-time token derived off-chain as Poseidon(preimage || "nullifier").
    /// @param  proof        Opaque proof bytes from the Barretenberg prover.
    /// @param  publicInputs [commitment_root, amount_min, amount_max, ts_min, ts_max]
    ///                      each as bytes32. publicInputs[0] must be a known Merkle root.
    function verifyReceipt(
        uint256 leafIndex,
        bytes32 nullifier,
        bytes calldata proof,
        bytes32[] calldata publicInputs
    ) external nonReentrant {
        PaymentRecord storage p = payments[leafIndex];

        if (p.state != PaymentState.Pending)   revert NotPending(leafIndex);
        if (nullifiers[nullifier])              revert NullifierUsed(nullifier);

        bytes32 root = bytes32(publicInputs[0]);
        if (!knownRoots[root])                 revert UnknownRoot(root);

        // Checks-Effects-Interactions: update state before external calls.
        p.state              = PaymentState.Settled;
        nullifiers[nullifier] = true;

        if (!receiptVerifier.verify(proof, publicInputs)) revert ProofInvalid();

        address destination = p.offrampTarget != address(0) ? p.offrampTarget : p.recipient;
        _safeTransfer(address(cNGN), destination, p.amount);

        emit ReceiptVerified(leafIndex, nullifier, destination);
    }

    /// @notice Burn a nullifier for a credit-batch attestation proof.
    ///         This does not release escrow funds directly — it records that an
    ///         attestation was consumed so it cannot be replayed by a lender's system.
    ///         The payment(s) included in the batch remain in Pending state.
    /// @param  nullifier    Unique nullifier for this attestation.
    /// @param  proof        Opaque proof bytes.
    /// @param  publicInputs [commitment_root, threshold, window_start, window_end] as bytes32.
    function consumeAttestation(
        bytes32 nullifier,
        bytes calldata proof,
        bytes32[] calldata publicInputs
    ) external nonReentrant {
        if (nullifiers[nullifier]) revert NullifierUsed(nullifier);

        bytes32 root = bytes32(publicInputs[0]);
        if (!knownRoots[root]) revert UnknownRoot(root);

        nullifiers[nullifier] = true;

        if (!creditVerifier.verify(proof, publicInputs)) revert ProofInvalid();

        emit AttestationConsumed(nullifier);
    }

    // -------------------------------------------------------------------------
    // Admin — verifier swap (Ownable2Step)
    // -------------------------------------------------------------------------

    function setReceiptVerifier(address v) external onlyOwner {
        receiptVerifier = IVerifier(v);
        emit ReceiptVerifierUpdated(v);
    }

    function setCreditVerifier(address v) external onlyOwner {
        creditVerifier = IVerifier(v);
        emit CreditVerifierUpdated(v);
    }

    function setRootOracle(address oracle) external onlyOwner {
        rootOracle = oracle;
        emit RootOracleUpdated(oracle);
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _safeTransfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20Min.transfer.selector, to, amount)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20Min.transferFrom.selector, from, to, amount)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}

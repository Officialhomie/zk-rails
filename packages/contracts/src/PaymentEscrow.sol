// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IVerifier} from "./IVerifier.sol";
import {CommitmentRegistry} from "./CommitmentRegistry.sol";

/// @dev Minimal ERC-20 surface needed by this contract.
interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title  PaymentEscrow
/// @notice Holds cNGN tokens in escrow until the recipient presents a valid ZK receipt proof.
///
/// Flow:
///   1. Sender calls `createEscrow` — cNGN is locked, commitment is registered in CommitmentRegistry.
///   2. Off-chain: recipient obtains the Merkle path from the indexer, generates a receipt proof,
///      computes a nullifier = Poseidon(preimage || "nullifier") to prevent replay.
///   3. Recipient calls `settleEscrow` — verifier checks the proof; on success cNGN is released.
///
/// Privacy properties:
///   - The commitment (Poseidon hash of the preimage) is public; the preimage is not.
///   - The receipt proof can selectively disclose amount bounds and a time window without
///     revealing the exact amount, sender, or counterparty identity.
///   - Nullifiers prevent a valid proof from being replayed.
///
/// Offramp:
///   If `offrampTarget` is non-zero, settled cNGN is forwarded to that address
///   (e.g. OfframpRouter) instead of the recipient's wallet directly.

contract PaymentEscrow {
    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------

    enum EscrowState { Pending, Settled, Cancelled }

    struct Escrow {
        address sender;
        address recipient;
        uint256 amount;         // cNGN amount (18-decimal ERC-20)
        bytes32 commitment;     // Poseidon hash registered in CommitmentRegistry
        address offrampTarget;  // address(0) = send cNGN directly to recipient wallet
        EscrowState state;
    }

    // -------------------------------------------------------------------------
    // State
    // -------------------------------------------------------------------------

    IERC20 public immutable cNGN;
    CommitmentRegistry public immutable registry;
    IVerifier public receiptVerifier;

    mapping(uint256 => Escrow) public escrows;
    uint256 public nextEscrowId;

    /// @dev Nullifier set — each nullifier is spent exactly once.
    mapping(bytes32 => bool) public nullifierUsed;

    /// @dev Simple reentrancy guard.
    uint256 private _locked;

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------

    event EscrowCreated(
        uint256 indexed id,
        address indexed sender,
        address indexed recipient,
        uint256 amount,
        bytes32 commitment,
        address offrampTarget
    );
    event EscrowSettled(uint256 indexed id, bytes32 nullifier);
    event EscrowCancelled(uint256 indexed id);
    event VerifierUpdated(address newVerifier);

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------

    error Reentrancy();
    error NotPending(uint256 id);
    error NotSender(uint256 id);
    error NullifierReused(bytes32 nullifier);
    error ProofInvalid();
    error ZeroAmount();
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

    // -------------------------------------------------------------------------
    // Constructor
    // -------------------------------------------------------------------------

    constructor(address _cNGN, address _registry, address _receiptVerifier) {
        cNGN = IERC20(_cNGN);
        registry = CommitmentRegistry(_registry);
        receiptVerifier = IVerifier(_receiptVerifier);
    }

    // -------------------------------------------------------------------------
    // Core actions
    // -------------------------------------------------------------------------

    /// @notice Lock cNGN in escrow and register the payment commitment on-chain.
    /// @param  recipient      Address entitled to claim the funds after proof.
    /// @param  amount         cNGN amount (must be pre-approved on the token contract).
    /// @param  commitment     Poseidon hash of (sender_id, recipient_id, amount, timestamp, salt).
    ///                        Must match the preimage the recipient will use to generate a proof.
    /// @param  offrampTarget  If non-zero, settled cNGN is forwarded here (e.g. OfframpRouter)
    ///                        instead of the recipient's wallet.
    /// @return id             Escrow ID (also the CommitmentRegistry slot for this payment).
    function createEscrow(
        address recipient,
        uint256 amount,
        bytes32 commitment,
        address offrampTarget
    ) external nonReentrant returns (uint256 id) {
        if (amount == 0) revert ZeroAmount();
        _safeTransferFrom(address(cNGN), msg.sender, address(this), amount);

        id = nextEscrowId++;
        escrows[id] = Escrow({
            sender:        msg.sender,
            recipient:     recipient,
            amount:        amount,
            commitment:    commitment,
            offrampTarget: offrampTarget,
            state:         EscrowState.Pending
        });

        // Registering the commitment makes it part of the Merkle tree the indexer builds.
        // The recipient needs the resulting Merkle path to generate a receipt proof.
        registry.registerCommitment(commitment);

        emit EscrowCreated(id, msg.sender, recipient, amount, commitment, offrampTarget);
    }

    /// @notice Settle an escrow by presenting a valid ZK receipt proof.
    /// @param  id           Escrow ID returned by `createEscrow`.
    /// @param  nullifier    One-time token that prevents this proof from being replayed.
    ///                      Computed off-chain as Poseidon(preimage || "nullifier").
    /// @param  proof        Opaque proof bytes from the Barretenberg prover.
    /// @param  publicInputs ABI-encoded public inputs expected by the receipt verifier:
    ///                      [commitment_root, amount_min, amount_max, ts_min, ts_max]
    ///                      each packed as bytes32.
    function settleEscrow(
        uint256 id,
        bytes32 nullifier,
        bytes calldata proof,
        bytes32[] calldata publicInputs
    ) external nonReentrant {
        Escrow storage e = escrows[id];

        if (e.state != EscrowState.Pending) revert NotPending(id);
        if (nullifierUsed[nullifier]) revert NullifierReused(nullifier);

        // Checks-Effects-Interactions: update state before external call.
        e.state = EscrowState.Settled;
        nullifierUsed[nullifier] = true;

        if (!receiptVerifier.verify(proof, publicInputs)) revert ProofInvalid();

        address destination = e.offrampTarget != address(0) ? e.offrampTarget : e.recipient;
        _safeTransfer(address(cNGN), destination, e.amount);

        emit EscrowSettled(id, nullifier);
    }

    /// @notice Cancel an escrow and return cNGN to the sender.
    ///         Only the original sender may cancel, and only while the escrow is Pending.
    /// @dev    A time-lock (e.g. 72 h after creation) should be enforced in a production upgrade.
    ///         The stub here allows immediate cancellation for Phase 0–1 testing.
    function cancelEscrow(uint256 id) external nonReentrant {
        Escrow storage e = escrows[id];

        if (e.state != EscrowState.Pending) revert NotPending(id);
        if (e.sender != msg.sender) revert NotSender(id);

        e.state = EscrowState.Cancelled;
        _safeTransfer(address(cNGN), e.sender, e.amount);

        emit EscrowCancelled(id);
    }

    // -------------------------------------------------------------------------
    // Admin
    // -------------------------------------------------------------------------

    /// @notice Swap in the production Barretenberg-generated verifier.
    /// @dev    TODO: restrict to owner (Ownable2Step) before mainnet.
    function setReceiptVerifier(address newVerifier) external {
        receiptVerifier = IVerifier(newVerifier);
        emit VerifierUpdated(newVerifier);
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _safeTransfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.transfer.selector, to, amount)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.transferFrom.selector, from, to, amount)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}

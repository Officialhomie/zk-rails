// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {InvipayCommitments} from "../src/InvipayCommitments.sol";
import {DevelopmentVerifier} from "../src/DevelopmentVerifier.sol";

// ---------------------------------------------------------------------------
// Minimal mock cNGN ERC-20
// ---------------------------------------------------------------------------
contract MockCNGNv2 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "insufficient balance");
        require(allowance[from][msg.sender] >= amount, "insufficient allowance");
        balanceOf[from] -= amount;
        allowance[from][msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------
contract InvipayCommitmentsTest is Test {
    MockCNGNv2              internal token;
    DevelopmentVerifier     internal devVerifier;
    InvipayCommitments    internal invipay;

    address internal sender    = makeAddr("sender");
    address internal recipient = makeAddr("recipient");
    address internal oracle    = makeAddr("oracle");
    address internal offramp   = makeAddr("offramp");

    bytes32 internal constant COMMITMENT = keccak256("preimage-1");
    uint256 internal constant AMOUNT     = 840_000 * 1e18;

    // -----------------------------------------------------------------------
    // Setup
    // -----------------------------------------------------------------------

    function setUp() public {
        token      = new MockCNGNv2();
        devVerifier = new DevelopmentVerifier();
        invipay      = new InvipayCommitments(
            address(token),
            address(devVerifier), // receiptVerifier
            address(devVerifier), // creditVerifier
            oracle
        );

        token.mint(sender, AMOUNT * 100);
        vm.prank(sender);
        token.approve(address(invipay), type(uint256).max);
    }

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    function _submitRoot(bytes32 root) internal {
        vm.prank(oracle);
        invipay.submitRoot(root);
    }

    function _record(bytes32 commitment) internal returns (uint256) {
        vm.prank(sender);
        return invipay.recordPayment(recipient, AMOUNT, commitment, address(0));
    }

    function _settleArgs(bytes32 root) internal pure returns (bytes32[] memory) {
        bytes32[] memory pub = new bytes32[](5);
        pub[0] = root;
        // amount_min, amount_max, ts_min, ts_max — DevelopmentVerifier ignores these.
        return pub;
    }

    // -----------------------------------------------------------------------
    // recordPayment
    // -----------------------------------------------------------------------

    function test_recordPayment_locks_tokens_and_stores_leaf() public {
        uint256 senderBefore = token.balanceOf(sender);

        vm.prank(sender);
        uint256 idx = invipay.recordPayment(recipient, AMOUNT, COMMITMENT, address(0));

        assertEq(idx, 0);
        assertEq(invipay.nextLeafIndex(), 1);
        assertEq(token.balanceOf(address(invipay)), AMOUNT);
        assertEq(token.balanceOf(sender), senderBefore - AMOUNT);
        assertEq(invipay.leaves(0), COMMITMENT);
    }

    function test_recordPayment_reverts_on_zero_amount() public {
        vm.prank(sender);
        vm.expectRevert(InvipayCommitments.ZeroAmount.selector);
        invipay.recordPayment(recipient, 0, COMMITMENT, address(0));
    }

    function test_recordPayment_increments_leaf_index() public {
        _record(keccak256("c1"));
        _record(keccak256("c2"));
        _record(keccak256("c3"));
        assertEq(invipay.nextLeafIndex(), 3);
    }

    function test_recordPayment_stores_offramp_target() public {
        vm.prank(sender);
        uint256 idx = invipay.recordPayment(recipient, AMOUNT, COMMITMENT, offramp);
        (,,,address stored,) = invipay.payments(idx);
        assertEq(stored, offramp);
    }

    // -----------------------------------------------------------------------
    // submitRoot / ring buffer
    // -----------------------------------------------------------------------

    function test_submitRoot_rejects_non_oracle() public {
        vm.prank(makeAddr("hacker"));
        vm.expectRevert(InvipayCommitments.NotOracle.selector);
        invipay.submitRoot(keccak256("bad"));
    }

    function test_submitRoot_advances_ring_index() public {
        bytes32 r1 = keccak256("root-1");
        bytes32 r2 = keccak256("root-2");
        _submitRoot(r1);
        _submitRoot(r2);

        assertTrue(invipay.isKnownRoot(r1));
        assertTrue(invipay.isKnownRoot(r2));
        assertEq(invipay.currentRoot(), r2);
    }

    function test_currentRoot_returns_latest() public {
        _submitRoot(keccak256("r1"));
        bytes32 r2 = keccak256("r2");
        _submitRoot(r2);
        assertEq(invipay.currentRoot(), r2);
    }

    // -----------------------------------------------------------------------
    // Ring buffer sanity (checklist item 8)
    // -----------------------------------------------------------------------

    /// @dev After 31 `submitRoot` calls the first root is evicted (ring has 30 slots).
    ///      Proof against evicted root → UnknownRoot.
    ///      Proof against the 30th root → still valid.
    function test_ringbuffer_evicts_oldest_root_after_31_submissions() public {
        // Record a payment so we have something to settle.
        _record(COMMITMENT);

        bytes32[31] memory submittedRoots;
        for (uint256 i = 0; i < 31; i++) {
            submittedRoots[i] = keccak256(abi.encode("root", i));
            _submitRoot(submittedRoots[i]);
        }

        bytes32 root1  = submittedRoots[0];  // first submitted, should be evicted
        bytes32 root30 = submittedRoots[29]; // 30th submitted, should still be known

        // Root #1 is evicted after 31 submissions (ring buffer wraps, overwrites slot 0).
        assertFalse(invipay.isKnownRoot(root1), "root1 should be evicted");

        // Root #30 is still in the buffer.
        assertTrue(invipay.isKnownRoot(root30), "root30 should still be known");

        // Proof using evicted root → revert.
        bytes32 n1 = keccak256("nullifier-evicted");
        vm.expectRevert(abi.encodeWithSelector(InvipayCommitments.UnknownRoot.selector, root1));
        invipay.verifyReceipt(0, n1, hex"", _settleArgs(root1));

        // Record a second payment so we can settle with root30.
        _record(keccak256("preimage-2"));

        // Proof using root30 → succeeds.
        bytes32 n30 = keccak256("nullifier-30");
        invipay.verifyReceipt(1, n30, hex"", _settleArgs(root30));
        assertEq(token.balanceOf(recipient), AMOUNT);
    }

    // -----------------------------------------------------------------------
    // verifyReceipt
    // -----------------------------------------------------------------------

    function test_verifyReceipt_releases_to_recipient() public {
        uint256 idx = _record(COMMITMENT);
        bytes32 root = keccak256("root");
        _submitRoot(root);

        bytes32 nullifier = keccak256("nullifier-a");
        invipay.verifyReceipt(idx, nullifier, hex"", _settleArgs(root));

        assertEq(token.balanceOf(recipient), AMOUNT);
        assertEq(token.balanceOf(address(invipay)), 0);
        assertTrue(invipay.nullifiers(nullifier));
    }

    function test_verifyReceipt_routes_to_offramp() public {
        vm.prank(sender);
        uint256 idx = invipay.recordPayment(recipient, AMOUNT, COMMITMENT, offramp);

        bytes32 root = keccak256("root");
        _submitRoot(root);

        invipay.verifyReceipt(idx, keccak256("n"), hex"", _settleArgs(root));

        assertEq(token.balanceOf(offramp), AMOUNT);
        assertEq(token.balanceOf(recipient), 0);
    }

    function test_verifyReceipt_reverts_unknown_root() public {
        uint256 idx = _record(COMMITMENT);
        bytes32 badRoot = keccak256("unknown");

        vm.expectRevert(abi.encodeWithSelector(InvipayCommitments.UnknownRoot.selector, badRoot));
        invipay.verifyReceipt(idx, keccak256("n"), hex"", _settleArgs(badRoot));
    }

    function test_verifyReceipt_reverts_nullifier_reuse() public {
        uint256 idx1 = _record(COMMITMENT);
        bytes32 root = keccak256("root");
        _submitRoot(root);

        bytes32 nullifier = keccak256("reused");
        invipay.verifyReceipt(idx1, nullifier, hex"", _settleArgs(root));

        // Second payment, same nullifier → revert.
        uint256 idx2 = _record(keccak256("c2"));
        vm.expectRevert(abi.encodeWithSelector(InvipayCommitments.NullifierUsed.selector, nullifier));
        invipay.verifyReceipt(idx2, nullifier, hex"", _settleArgs(root));
    }

    function test_verifyReceipt_reverts_on_already_settled() public {
        uint256 idx = _record(COMMITMENT);
        bytes32 root = keccak256("root");
        _submitRoot(root);

        invipay.verifyReceipt(idx, keccak256("n1"), hex"", _settleArgs(root));

        vm.expectRevert(abi.encodeWithSelector(InvipayCommitments.NotPending.selector, idx));
        invipay.verifyReceipt(idx, keccak256("n2"), hex"", _settleArgs(root));
    }

    // -----------------------------------------------------------------------
    // consumeAttestation
    // -----------------------------------------------------------------------

    function test_consumeAttestation_burns_nullifier() public {
        bytes32 root = keccak256("root");
        _submitRoot(root);

        bytes32[] memory pub = new bytes32[](4);
        pub[0] = root;

        bytes32 nullifier = keccak256("attestation-nullifier");
        invipay.consumeAttestation(nullifier, hex"", pub);
        assertTrue(invipay.nullifiers(nullifier));
    }

    function test_consumeAttestation_reverts_nullifier_reuse() public {
        bytes32 root = keccak256("root");
        _submitRoot(root);

        bytes32[] memory pub = new bytes32[](4);
        pub[0] = root;

        bytes32 nullifier = keccak256("attest-n");
        invipay.consumeAttestation(nullifier, hex"", pub);

        vm.expectRevert(abi.encodeWithSelector(InvipayCommitments.NullifierUsed.selector, nullifier));
        invipay.consumeAttestation(nullifier, hex"", pub);
    }

    function test_consumeAttestation_reverts_unknown_root() public {
        bytes32[] memory pub = new bytes32[](4);
        pub[0] = keccak256("unknown-root");

        vm.expectRevert(abi.encodeWithSelector(
            InvipayCommitments.UnknownRoot.selector, pub[0]
        ));
        invipay.consumeAttestation(keccak256("n"), hex"", pub);
    }

    // -----------------------------------------------------------------------
    // cancelPayment
    // -----------------------------------------------------------------------

    function test_cancelPayment_returns_tokens() public {
        uint256 senderBefore = token.balanceOf(sender);
        uint256 idx = _record(COMMITMENT);

        vm.prank(sender);
        invipay.cancelPayment(idx);

        assertEq(token.balanceOf(sender), senderBefore);
        assertEq(token.balanceOf(address(invipay)), 0);
    }

    function test_cancelPayment_reverts_if_not_sender() public {
        uint256 idx = _record(COMMITMENT);
        vm.prank(makeAddr("outsider"));
        vm.expectRevert(abi.encodeWithSelector(InvipayCommitments.NotSender.selector, idx));
        invipay.cancelPayment(idx);
    }

    function test_cancelPayment_reverts_after_settlement() public {
        uint256 idx = _record(COMMITMENT);
        bytes32 root = keccak256("root");
        _submitRoot(root);
        invipay.verifyReceipt(idx, keccak256("n"), hex"", _settleArgs(root));

        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(InvipayCommitments.NotPending.selector, idx));
        invipay.cancelPayment(idx);
    }

    // -----------------------------------------------------------------------
    // Ownable admin
    // -----------------------------------------------------------------------

    function test_setReceiptVerifier_reverts_for_non_owner() public {
        address outsider = makeAddr("outsider");
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, outsider));
        invipay.setReceiptVerifier(address(0x1));
    }

    function test_setCreditVerifier_reverts_for_non_owner() public {
        address outsider = makeAddr("outsider2");
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, outsider));
        invipay.setCreditVerifier(address(0x2));
    }

    function test_setRootOracle_reverts_for_non_owner() public {
        address outsider = makeAddr("outsider3");
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, outsider));
        invipay.setRootOracle(address(0x3));
    }

    function test_setReceiptVerifier_owner_succeeds() public {
        DevelopmentVerifier v2 = new DevelopmentVerifier();
        invipay.setReceiptVerifier(address(v2));
        assertEq(address(invipay.receiptVerifier()), address(v2));
    }

    // -----------------------------------------------------------------------
    // Fuzz
    // -----------------------------------------------------------------------

    function testFuzz_recordAndSettle(uint256 amount, bytes32 commitment) public {
        amount = bound(amount, 1, type(uint128).max);
        token.mint(sender, amount);

        vm.prank(sender);
        uint256 idx = invipay.recordPayment(recipient, amount, commitment, address(0));

        bytes32 root = keccak256(abi.encode("fuzz-root", commitment));
        _submitRoot(root);

        bytes32 nullifier = keccak256(abi.encode("fuzz-n", commitment, amount));
        invipay.verifyReceipt(idx, nullifier, hex"", _settleArgs(root));

        assertEq(token.balanceOf(recipient), amount);
    }
}

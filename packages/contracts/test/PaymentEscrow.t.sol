// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {PaymentEscrow} from "../src/PaymentEscrow.sol";
import {CommitmentRegistry} from "../src/CommitmentRegistry.sol";
import {DevelopmentVerifier} from "../src/DevelopmentVerifier.sol";

// ---------------------------------------------------------------------------
// Minimal ERC-20 mock — avoids external dependencies in Phase 0 tests.
// ---------------------------------------------------------------------------
contract MockCNGN {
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
contract PaymentEscrowTest is Test {
    MockCNGN        internal token;
    CommitmentRegistry internal registry;
    DevelopmentVerifier internal verifier;
    PaymentEscrow   internal escrow;

    address internal sender    = makeAddr("sender");
    address internal recipient = makeAddr("recipient");

    bytes32 internal constant COMMITMENT = keccak256("payment-preimage-1");
    uint256 internal constant AMOUNT     = 840_000 * 1e18; // ₦840,000 in 18-decimal units

    function setUp() public {
        token    = new MockCNGN();
        registry = new CommitmentRegistry();
        verifier = new DevelopmentVerifier();
        escrow   = new PaymentEscrow(address(token), address(registry), address(verifier));

        token.mint(sender, AMOUNT * 10);
        vm.prank(sender);
        token.approve(address(escrow), type(uint256).max);
    }

    // -------------------------------------------------------------------------
    // createEscrow
    // -------------------------------------------------------------------------

    function test_createEscrow_locks_tokens_and_registers_commitment() public {
        uint256 senderBefore = token.balanceOf(sender);

        vm.prank(sender);
        uint256 id = escrow.createEscrow(recipient, AMOUNT, COMMITMENT, address(0));

        assertEq(id, 0);
        assertEq(escrow.nextEscrowId(), 1);
        assertEq(token.balanceOf(address(escrow)), AMOUNT);
        assertEq(token.balanceOf(sender), senderBefore - AMOUNT);
        // Commitment must appear in the registry at the same slot.
        assertEq(registry.commitments(0), COMMITMENT);
    }

    function test_createEscrow_reverts_on_zero_amount() public {
        vm.prank(sender);
        vm.expectRevert(PaymentEscrow.ZeroAmount.selector);
        escrow.createEscrow(recipient, 0, COMMITMENT, address(0));
    }

    function test_createEscrow_sets_offramp_target() public {
        address offramp = makeAddr("offramp");
        vm.prank(sender);
        uint256 id = escrow.createEscrow(recipient, AMOUNT, COMMITMENT, offramp);

        (,,,,address storedOfframp,) = _loadEscrow(id);
        assertEq(storedOfframp, offramp);
    }

    // -------------------------------------------------------------------------
    // settleEscrow
    // -------------------------------------------------------------------------

    function test_settleEscrow_releases_to_recipient() public {
        vm.prank(sender);
        uint256 id = escrow.createEscrow(recipient, AMOUNT, COMMITMENT, address(0));

        bytes32 nullifier = keccak256("nullifier-1");
        bytes32[] memory pubInputs = new bytes32[](1);
        pubInputs[0] = COMMITMENT;

        // DevelopmentVerifier always returns true — valid for Phase 0.
        escrow.settleEscrow(id, nullifier, hex"", pubInputs);

        assertEq(token.balanceOf(recipient), AMOUNT);
        assertEq(token.balanceOf(address(escrow)), 0);
        assertTrue(escrow.nullifierUsed(nullifier));
    }

    function test_settleEscrow_routes_to_offramp_target() public {
        address offramp = makeAddr("offramp");

        vm.prank(sender);
        uint256 id = escrow.createEscrow(recipient, AMOUNT, COMMITMENT, offramp);

        bytes32 nullifier = keccak256("nullifier-2");
        bytes32[] memory pubInputs = new bytes32[](1);
        pubInputs[0] = COMMITMENT;

        escrow.settleEscrow(id, nullifier, hex"", pubInputs);

        assertEq(token.balanceOf(offramp), AMOUNT);
        assertEq(token.balanceOf(recipient), 0);
    }

    function test_settleEscrow_reverts_on_nullifier_reuse() public {
        vm.prank(sender);
        uint256 id = escrow.createEscrow(recipient, AMOUNT, COMMITMENT, address(0));

        bytes32 nullifier = keccak256("nullifier-3");
        bytes32[] memory pubInputs = new bytes32[](1);
        pubInputs[0] = COMMITMENT;

        escrow.settleEscrow(id, nullifier, hex"", pubInputs);

        // Second escrow with different commitment.
        bytes32 c2 = keccak256("payment-preimage-2");
        vm.prank(sender);
        uint256 id2 = escrow.createEscrow(recipient, AMOUNT, c2, address(0));

        vm.expectRevert(abi.encodeWithSelector(PaymentEscrow.NullifierReused.selector, nullifier));
        escrow.settleEscrow(id2, nullifier, hex"", pubInputs);
    }

    function test_settleEscrow_reverts_on_already_settled() public {
        vm.prank(sender);
        uint256 id = escrow.createEscrow(recipient, AMOUNT, COMMITMENT, address(0));

        bytes32 nullifier1 = keccak256("nullifier-4a");
        bytes32[] memory pubInputs = new bytes32[](1);
        pubInputs[0] = COMMITMENT;
        escrow.settleEscrow(id, nullifier1, hex"", pubInputs);

        bytes32 nullifier2 = keccak256("nullifier-4b");
        vm.expectRevert(abi.encodeWithSelector(PaymentEscrow.NotPending.selector, id));
        escrow.settleEscrow(id, nullifier2, hex"", pubInputs);
    }

    // -------------------------------------------------------------------------
    // cancelEscrow
    // -------------------------------------------------------------------------

    function test_cancelEscrow_returns_tokens_to_sender() public {
        uint256 senderBefore = token.balanceOf(sender);

        vm.prank(sender);
        uint256 id = escrow.createEscrow(recipient, AMOUNT, COMMITMENT, address(0));

        vm.prank(sender);
        escrow.cancelEscrow(id);

        assertEq(token.balanceOf(sender), senderBefore);
        assertEq(token.balanceOf(address(escrow)), 0);
    }

    function test_cancelEscrow_reverts_if_not_sender() public {
        vm.prank(sender);
        uint256 id = escrow.createEscrow(recipient, AMOUNT, COMMITMENT, address(0));

        address outsider = makeAddr("outsider");
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(PaymentEscrow.NotSender.selector, id));
        escrow.cancelEscrow(id);
    }

    function test_cancelEscrow_reverts_after_settle() public {
        vm.prank(sender);
        uint256 id = escrow.createEscrow(recipient, AMOUNT, COMMITMENT, address(0));

        bytes32 nullifier = keccak256("nullifier-5");
        bytes32[] memory pubInputs = new bytes32[](1);
        pubInputs[0] = COMMITMENT;
        escrow.settleEscrow(id, nullifier, hex"", pubInputs);

        vm.prank(sender);
        vm.expectRevert(abi.encodeWithSelector(PaymentEscrow.NotPending.selector, id));
        escrow.cancelEscrow(id);
    }

    // -------------------------------------------------------------------------
    // Fuzz
    // -------------------------------------------------------------------------

    function testFuzz_createAndSettle(uint256 amount, bytes32 commitment) public {
        amount = bound(amount, 1, type(uint128).max);
        token.mint(sender, amount);

        vm.prank(sender);
        token.approve(address(escrow), amount);

        vm.prank(sender);
        uint256 id = escrow.createEscrow(recipient, amount, commitment, address(0));

        bytes32 nullifier = keccak256(abi.encode("fuzz", commitment, amount));
        bytes32[] memory pubInputs = new bytes32[](1);
        pubInputs[0] = commitment;

        escrow.settleEscrow(id, nullifier, hex"", pubInputs);

        assertEq(token.balanceOf(recipient), amount);
    }

    // -------------------------------------------------------------------------
    // Internal helpers
    // -------------------------------------------------------------------------

    function _loadEscrow(uint256 id)
        internal
        view
        returns (
            address _sender,
            address _recipient,
            uint256 _amount,
            bytes32 _commitment,
            address _offrampTarget,
            PaymentEscrow.EscrowState _state
        )
    {
        (_sender, _recipient, _amount, _commitment, _offrampTarget, _state) = escrow.escrows(id);
    }
}

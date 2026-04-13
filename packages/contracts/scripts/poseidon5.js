#!/usr/bin/env node
/**
 * poseidon5.js — Poseidon BN254 hash for 5 field elements.
 * Used by PoseidonParity.t.sol via `vm.ffi` to verify Noir circuit parity.
 *
 * Usage:
 *   node scripts/poseidon5.js <field1> <field2> <field3> <field4> <field5>
 *   Each argument is a decimal or 0x-prefixed hex number.
 *
 * Output: 32-byte ABI-encoded result written to stdout (matches vm.ffi expectation).
 *
 * Install deps once:
 *   cd packages/contracts && npm install circomlibjs
 */

const { buildPoseidon } = require("circomlibjs");

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 5) {
    process.stderr.write("Usage: poseidon5.js <f1> <f2> <f3> <f4> <f5>\n");
    process.exit(1);
  }

  // Accept both decimal and 0x-hex inputs (Foundry vm.toString outputs 0x-prefixed hex for bytes32).
  const inputs = args.map((a) => BigInt(a));

  const poseidon = await buildPoseidon();
  const hash = poseidon(inputs);

  // poseidon.F.toString gives a decimal string of the BN254 field element.
  // Pad to 32 bytes (64 hex chars).
  const hashHex = poseidon.F.toString(hash, 16).padStart(64, "0");

  // ABI-encode as bytes32: 32 bytes, big-endian.
  const buf = Buffer.from(hashHex, "hex");
  process.stdout.write(buf);
}

main().catch((err) => {
  process.stderr.write(err.toString() + "\n");
  process.exit(1);
});

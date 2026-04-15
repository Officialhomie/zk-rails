import { PoseidonMerkleTree } from "@invipay/indexer";
import { keccak256, toHex, type Hex } from "viem";

const SNARK_FIELD =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

function fieldFromAddr(a: `0x${string}`): bigint {
  return BigInt(a) % SNARK_FIELD;
}

function fieldFromCorrelation(correlationId: string): bigint {
  const hex = correlationId.replace(/-/g, "");
  return BigInt("0x" + hex) % SNARK_FIELD;
}

function fieldFromBank(bankCode: string, accountNumber: string): bigint {
  const h = keccak256(toHex(`${bankCode}:${accountNumber}`));
  return BigInt(h) % SNARK_FIELD;
}

/** Poseidon hash_5 matching circuits / indexer leaf format. */
export async function computePaymentCommitment(input: {
  payerWallet: `0x${string}`;
  bankCode: string;
  accountNumber: string;
  amountMinor: bigint;
  timestampSec: bigint;
  correlationId: string;
}): Promise<Hex> {
  const tree = await PoseidonMerkleTree.create();
  const leaf = tree.hash5([
    fieldFromAddr(input.payerWallet),
    fieldFromBank(input.bankCode, input.accountNumber),
    input.amountMinor,
    input.timestampSec,
    fieldFromCorrelation(input.correlationId)
  ]);
  return ("0x" + leaf.toString(16).padStart(64, "0")) as Hex;
}

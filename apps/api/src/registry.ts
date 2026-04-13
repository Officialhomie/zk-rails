import { createPublicClient, http, type Hex } from "viem";
import { baseSepolia } from "viem/chains";
import { commitmentRegistryAbi } from "./abi.js";

export async function readNextCommitmentId(rpcUrl: string, registry: Hex): Promise<bigint> {
  const client = createPublicClient({
    chain: baseSepolia,
    transport: http(rpcUrl)
  });
  return client.readContract({
    address: registry,
    abi: commitmentRegistryAbi,
    functionName: "nextId"
  });
}

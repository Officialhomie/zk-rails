/** Minimal ABI for CommitmentRegistry (append-only log). */
export const commitmentRegistryAbi = [
  {
    type: "event",
    name: "CommitmentRegistered",
    inputs: [
      { name: "id", type: "uint256", indexed: true },
      { name: "commitment", type: "bytes32", indexed: true },
      { name: "submitter", type: "address", indexed: true }
    ]
  }
] as const;

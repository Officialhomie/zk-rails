import { useCallback, useState } from "react";
import { createPublicClient, http, type Hex } from "viem";
import { baseSepolia } from "viem/chains";

const verifierAbi = [
  {
    type: "function",
    name: "verify",
    stateMutability: "nonpayable",
    inputs: [
      { name: "proof", type: "bytes" },
      { name: "publicInputs", type: "bytes32[]" }
    ],
    outputs: [{ name: "ok", type: "bool" }]
  }
] as const;

const DUMMY_ACCOUNT = "0x0000000000000000000000000000000000000001" as const;

type Props = {
  rpcUrl?: string;
};

/**
 * Optional client-side check against IVerifier.verify (e.g. DevelopmentVerifier on testnet).
 * Paste opaque proof hex + JSON array of 0x-prefixed public inputs.
 */
export function ProofVerifier({ rpcUrl }: Props) {
  const verifier = import.meta.env.VITE_RECEIPT_VERIFIER_ADDRESS as Hex | undefined;
  const rpc = rpcUrl ?? (import.meta.env.VITE_RPC_URL as string | undefined) ?? "https://sepolia.base.org";
  const [proofHex, setProofHex] = useState("");
  const [inputsJson, setInputsJson] = useState("[]");
  const [status, setStatus] = useState<"idle" | "pending" | "ok" | "err">("idle");
  const [message, setMessage] = useState("");

  const run = useCallback(async () => {
    if (!verifier) {
      setStatus("err");
      setMessage("Set VITE_RECEIPT_VERIFIER_ADDRESS in apps/web/.env for verification.");
      return;
    }
    setStatus("pending");
    setMessage("Calling verifier contract…");
    try {
      const proof = proofHex.trim().replace(/^0x/, "");
      if (!proof) throw new Error("proof hex required");
      const bytes = (`0x${proof}`) as Hex;
      const arr = JSON.parse(inputsJson) as string[];
      if (!Array.isArray(arr)) throw new Error("publicInputs must be a JSON array");
      const publicInputs = arr.map((x) => x as Hex);
      const client = createPublicClient({ chain: baseSepolia, transport: http(rpc) });
      const { result: ok } = await client.simulateContract({
        address: verifier,
        abi: verifierAbi,
        functionName: "verify",
        args: [bytes, publicInputs],
        account: DUMMY_ACCOUNT
      });
      setStatus(ok ? "ok" : "err");
      setMessage(ok ? "Verifier returned true." : "Verifier returned false.");
    } catch (e) {
      setStatus("err");
      setMessage(e instanceof Error ? e.message : String(e));
    }
  }, [proofHex, inputsJson, verifier, rpc]);

  if (!verifier) {
    return (
      <section className="proof-panel">
        <h2>Proof verification</h2>
        <p className="receipt-muted">
          Configure <code>VITE_RECEIPT_VERIFIER_ADDRESS</code> to enable on-chain proof checks from this page.
        </p>
      </section>
    );
  }

  return (
    <section className="proof-panel">
      <h2>Proof verification</h2>
      <p className="receipt-muted">
        Advanced: paste proof bytes and public inputs to call <code>IVerifier.verify</code> via RPC.
      </p>
      <label className="receipt-label">Proof (hex)</label>
      <textarea
        className="receipt-textarea"
        rows={3}
        value={proofHex}
        onChange={(e) => setProofHex(e.target.value)}
        placeholder="0x…"
      />
      <label className="receipt-label">Public inputs (JSON array of bytes32 hex)</label>
      <textarea
        className="receipt-textarea"
        rows={4}
        value={inputsJson}
        onChange={(e) => setInputsJson(e.target.value)}
        placeholder='["0x…","0x…"]'
      />
      <button type="button" className="receipt-btn" onClick={() => void run()} disabled={status === "pending"}>
        {status === "pending" ? "Verifying…" : "Verify on-chain"}
      </button>
      {status !== "idle" && (
        <p className={status === "ok" ? "receipt-success" : status === "err" ? "receipt-error" : "receipt-muted"}>
          {message}
        </p>
      )}
    </section>
  );
}

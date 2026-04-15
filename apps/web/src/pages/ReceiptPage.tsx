import { useEffect, useState } from "react";
import { useParams, Link } from "react-router-dom";
import { ReceiptQR } from "../components/ReceiptQR.js";
import { ProofVerifier } from "../components/ProofVerifier.js";

type ReceiptPayload = {
  amount: string;
  date: string;
  status: string;
  receiptUrl: string;
  qrUrl: string;
  proofAvailable?: boolean;
  state?: string;
};

type ApiEnvelope<T> =
  | { success: true; data: T }
  | { success: false; error: string; code: string };

const COMMITMENT_HEX = /^[a-fA-F0-9]{64}$/;

const apiBase = import.meta.env.VITE_API_URL ?? "http://localhost:8787";

export default function ReceiptPage() {
  const { commitment } = useParams<{ commitment: string }>();
  const [data, setData] = useState<ReceiptPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    if (!commitment) {
      setPhase("error");
      setError("Missing commitment in URL.");
      return;
    }
    const path = commitment.startsWith("0x") ? commitment.slice(2) : commitment;
    if (!COMMITMENT_HEX.test(path)) {
      setPhase("error");
      setError("Invalid commitment: must be a 64-character hex string.");
      return;
    }
    let cancelled = false;
    setPhase("loading");
    setError(null);
    void (async () => {
      try {
        const res = await fetch(`${apiBase}/receipts/0x${path}`);
        const j = (await res.json()) as ApiEnvelope<ReceiptPayload>;
        if (!res.ok || !j.success) {
          if (!cancelled) {
            setPhase("error");
            if (!j.success) {
              setError(
                j.code === "NOT_FOUND"
                  ? "No receipt found for this commitment."
                  : j.error ?? `Request failed (${res.status}).`
              );
            } else {
              setError(res.status === 404 ? "No receipt found for this commitment." : `Server error (${res.status}).`);
            }
          }
          return;
        }
        if (!cancelled) {
          setData(j.data);
          setPhase("ready");
        }
      } catch {
        if (!cancelled) {
          setPhase("error");
          setError("Network error. Check your connection and API URL (VITE_API_URL).");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [commitment]);

  if (phase === "loading") {
    return (
      <main className="cr-shell receipt-page">
        <p className="receipt-status-msg">Loading receipt…</p>
        <p className="receipt-muted">If this takes more than a few seconds, the API may be unreachable.</p>
      </main>
    );
  }

  if (phase === "error" || !data) {
    return (
      <main className="cr-shell receipt-page">
        <h1>Receipt</h1>
        <p className="receipt-error">{error ?? "Unknown error"}</p>
        <p className="receipt-recovery">
          Confirm the commitment hash is correct and that the payment API is running. You can retry by refreshing the page.
        </p>
        <Link to="/" className="receipt-link">
          Back to home
        </Link>
      </main>
    );
  }

  const badge =
    data.status === "PAID" ? "PAID" : data.status === "FAILED" ? "FAILED" : "PENDING";

  return (
    <main className="cr-shell receipt-page">
      <h1>Payment receipt</h1>
      <p className={`receipt-badge receipt-badge--${badge.toLowerCase()}`}>{badge}</p>
      <dl className="receipt-dl">
        <dt>Amount (cNGN)</dt>
        <dd>{data.amount}</dd>
        <dt>Created</dt>
        <dd>{new Date(data.date).toLocaleString()}</dd>
        <dt>On-chain state</dt>
        <dd>{data.state ?? "—"}</dd>
      </dl>
      <ReceiptQR url={data.qrUrl || data.receiptUrl} />
      <ProofVerifier />
      <p className="receipt-muted">
        <a href={data.receiptUrl} className="receipt-link">
          Open receipt URL
        </a>{" "}
        ·{" "}
        <a href={`${apiBase}/receipts/0x${(commitment ?? "").replace(/^0x/, "")}/pdf`} className="receipt-link">
          Download PDF
        </a>
      </p>
      <Link to="/" className="receipt-link">
        Back to home
      </Link>
    </main>
  );
}

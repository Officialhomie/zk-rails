import { Link } from "react-router-dom";

export default function HomePage() {
  return (
    <main className="cr-shell">
      <h1>Invipay</h1>
      <p className="cr-lede">
        Merchant console (PWA). Commitments, receipts, and Paycrest offramp status are available via the API and receipt
        links.
      </p>
      <p>
        <Link to="/receipt/demo" className="receipt-link">
          Sample receipt route
        </Link>{" "}
        (replace <code>demo</code> with a commitment hex from a real payment)
      </p>
    </main>
  );
}

/**
 * index.ts — Invipay indexer.
 *
 * What it does:
 *   1. Subscribes to PaymentRecorded events via WebSocket (viem watchEvent).
 *   2. Adds each new commitment leaf to the in-memory Poseidon Merkle tree.
 *   3. Calls InvipayCommitments.submitRoot() on-chain after each new leaf.
 *   4. Persists every event row to Postgres (with replay-safe cursor tracking).
 *   5. Exposes a /path/:leafIndex HTTP endpoint for provers to fetch Merkle paths.
 *   6. Stores encrypted preimage blobs posted by senders.
 *
 * Environment variables (see .env.example):
 *   RPC_URL_WS              — Base Sepolia WebSocket RPC
 *   RPC_URL_HTTP            — Base Sepolia HTTP RPC for write calls
 *   INVIPAY_COMMITMENTS_ADDRESS — InvipayCommitments contract address
 *   DATABASE_URL            — Postgres connection string
 *   ORACLE_PRIVATE_KEY      — Private key of the oracle wallet (calls submitRoot)
 *   PREIMAGE_ENCRYPTION_KEY — 32-byte hex key for encrypting preimages
 *   PORT                    — HTTP server port (default: 3001)
 *   OFFRAMP_CALLBACK_URL    — optional POST target after ONCHAIN_CONFIRMED (e.g. API /internal/trigger-offramp)
 *   INTERNAL_OFFRAMP_SECRET — shared secret header x-internal-secret for callback
 *
 * Replay correctness:
 *   On restart, the indexer reads `last_block` from Postgres and replays all
 *   PaymentRecorded logs from that block onwards. Duplicate events are idempotent
 *   (INSERT ... ON CONFLICT DO NOTHING), ensuring no gaps and no duplicates.
 */

import {
  createPublicClient,
  createWalletClient,
  http,
  webSocket,
  parseAbiItem,
  type Hex,
} from "viem";
import { baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { invipayCommitmentsAbi } from "./abi.js";
import { IndexerDb }          from "./db.js";
import { indexerLogger }      from "./logger.js";
import { PoseidonMerkleTree } from "./merkle.js";
import { decryptPreimage, encryptPreimage, keyFromHex } from "./preimage.js";

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val) throw new Error(`Missing required env var: ${name}`);
  return val;
}

// ---------------------------------------------------------------------------
// Event ABI
// ---------------------------------------------------------------------------

const paymentRecordedEvent = parseAbiItem(
  "event PaymentRecorded(uint256 indexed leafIndex, bytes32 indexed commitment, address indexed sender, address recipient, uint256 amount, address offrampTarget)"
);

// ---------------------------------------------------------------------------
// IndexerConfig (for library use)
// ---------------------------------------------------------------------------

export type IndexerConfig = {
  rpcUrl:         string;
  registryAddress?: Hex;  // legacy CommitmentRegistry (Phase 0)
  fromBlock?:      bigint;
};

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export async function startIndexer(): Promise<void> {
  const INVIPAY_COMMITMENTS_ADDRESS = requireEnv("INVIPAY_COMMITMENTS_ADDRESS") as Hex;
  const DB_URL        = requireEnv("DATABASE_URL");
  const ORACLE_KEY    = requireEnv("ORACLE_PRIVATE_KEY") as Hex;
  const ENC_KEY_HEX   = requireEnv("PREIMAGE_ENCRYPTION_KEY");
  const WS_RPC        = requireEnv("RPC_URL_WS");
  const HTTP_RPC      = requireEnv("RPC_URL_HTTP");
  const PORT          = parseInt(process.env["PORT"] ?? "3001", 10);

  // Clients.
  const wsClient = createPublicClient({ chain: baseSepolia, transport: webSocket(WS_RPC) });
  const httpClient = createPublicClient({ chain: baseSepolia, transport: http(HTTP_RPC) });
  const oracle = createWalletClient({
    chain:     baseSepolia,
    transport: http(HTTP_RPC),
    account:   privateKeyToAccount(ORACLE_KEY),
  });

  // Database.
  const db = new IndexerDb({ connectionString: DB_URL });
  await db.migrate();

  // Poseidon Merkle tree.
  const tree = await PoseidonMerkleTree.create();

  // Encryption key.
  const encKey = await keyFromHex(ENC_KEY_HEX);

  // -------------------------------------------------------------------------
  // Replay historical events on startup (cursor-based).
  // -------------------------------------------------------------------------

  const lastBlock = await db.getLastBlock();
  indexerLogger.info("indexer_replay_start", { fromBlock: lastBlock.toString() });

  const historicLogs = await httpClient.getLogs({
    address:   INVIPAY_COMMITMENTS_ADDRESS,
    event:     paymentRecordedEvent,
    fromBlock: lastBlock === 0n ? 0n : lastBlock,
    toBlock:   "latest",
  });

  for (const log of historicLogs) {
    await _handleLog(log as LogEntry, tree, db, oracle, INVIPAY_COMMITMENTS_ADDRESS, encKey);
  }

  indexerLogger.info("indexer_replay_done", { count: historicLogs.length });

  // -------------------------------------------------------------------------
  // Live WebSocket subscription.
  // -------------------------------------------------------------------------

  wsClient.watchEvent({
    address: INVIPAY_COMMITMENTS_ADDRESS,
    event:   paymentRecordedEvent,
    onLogs:  async (logs) => {
      for (const log of logs) {
        await _handleLog(log as LogEntry, tree, db, oracle, INVIPAY_COMMITMENTS_ADDRESS, encKey);
      }
    },
    onError: (err) => indexerLogger.error("watchEvent_error", { error: String(err) }),
  });

  indexerLogger.info("indexer_subscribed", {});

  // -------------------------------------------------------------------------
  // HTTP API.
  // -------------------------------------------------------------------------

  const server = createServer((req, res) => _handleRequest(req, res, tree, db, encKey));
  server.listen(PORT, () => indexerLogger.info("indexer_http_listen", { port: PORT }));
}

// ---------------------------------------------------------------------------
// Legacy factory (backward-compat for Phase 0 consumers)
// ---------------------------------------------------------------------------

export function createIndexer(config: IndexerConfig) {
  const client = createPublicClient({
    chain:     baseSepolia,
    transport: http(config.rpcUrl),
  });

  return {
    async fetchRecentCommitments(limit = 20n) {
      const logs = await client.getLogs({
        address:   config.registryAddress,
        event:     paymentRecordedEvent,
        fromBlock: config.fromBlock ?? 0n,
        toBlock:   "latest",
      });
      return logs.slice(-Number(limit));
    },
  };
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

type LogEntry = {
  args?: {
    leafIndex?:    bigint;
    commitment?:   Hex;
    sender?:       Hex;
    recipient?:    Hex;
    amount?:       bigint;
    offrampTarget?: Hex;
  };
  transactionHash?: Hex | null;
  blockNumber?:     bigint | null;
};

// ---------------------------------------------------------------------------
// Log handler
// ---------------------------------------------------------------------------

async function _handleLog(
  log:          LogEntry,
  tree:         PoseidonMerkleTree,
  db:           IndexerDb,
  oracle:       ReturnType<typeof createWalletClient>,
  invipayCommitmentsAddress: Hex,
  _encKey:      Uint8Array,
): Promise<void> {
  const { leafIndex, commitment, sender, recipient, amount, offrampTarget } = log.args ?? {};
  if (leafIndex == null || !commitment || !sender || !recipient || amount == null) return;

  // Persist to Postgres (idempotent — ON CONFLICT DO NOTHING).
  await db.insertCommitment({
    leaf_index:     Number(leafIndex),
    commitment,
    sender,
    recipient,
    amount:         amount.toString(),
    offramp_target: offrampTarget ?? "0x0000000000000000000000000000000000000000",
    tx_hash:        log.transactionHash ?? "0x",
    block_number:   Number(log.blockNumber ?? 0n),
  });

  let pay = await db.findPaymentByCommitment(commitment);
  if (pay && pay.state === "ONCHAIN_PENDING") {
    const ok = await db.transitionPaymentState(
      pay.correlation_id,
      "ONCHAIN_PENDING",
      "ONCHAIN_CONFIRMED",
      Number(leafIndex),
      "PaymentRecorded event indexed"
    );
    if (ok) {
      pay = await db.findPaymentByCommitment(commitment);
    }
  }

  if (pay && pay.state === "ONCHAIN_CONFIRMED" && !pay.offramp_callback_sent) {
    const url = process.env.OFFRAMP_CALLBACK_URL;
    const sec = process.env.INTERNAL_OFFRAMP_SECRET;
    if (url && sec) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-internal-secret": sec
          },
          body: JSON.stringify({ correlationId: pay.correlation_id }),
          signal: AbortSignal.timeout(30_000)
        });
        if (res.ok) {
          await db.setOfframpCallbackSent(pay.correlation_id);
        } else {
          indexerLogger.warn("offramp_callback_failed", { status: res.status });
        }
      } catch (e) {
        indexerLogger.error("offramp_callback_error", { error: String(e) });
      }
    }
  }

  // Insert into Merkle tree (commitment is already the Poseidon leaf hash).
  tree.insert(BigInt(commitment));

  // Submit the new root on-chain.
  const newRoot = tree.root();
  try {
    await oracle.writeContract({
      chain:        baseSepolia,
      account:      oracle.account!,
      address:      invipayCommitmentsAddress,
      abi:          invipayCommitmentsAbi,
      functionName: "submitRoot",
      args:         [newRoot],
    });
    await db.updateMerkleRoot(Number(leafIndex), newRoot);
    indexerLogger.info("submit_root_ok", { leafIndex: leafIndex.toString(), root: newRoot });
  } catch (err) {
    indexerLogger.error("submit_root_failed", { error: String(err) });
  }

  // Advance cursor.
  if (log.blockNumber != null) await db.setLastBlock(BigInt(log.blockNumber));
}

// ---------------------------------------------------------------------------
// HTTP request handler
// ---------------------------------------------------------------------------

async function _handleRequest(
  req:    IncomingMessage,
  res:    ServerResponse,
  tree:   PoseidonMerkleTree,
  db:     IndexerDb,
  encKey: Uint8Array,
): Promise<void> {
  const url = req.url ?? "/";

  // GET /health
  if (url === "/health" && req.method === "GET") {
    _json(res, 200, { ok: true, root: tree.root() });
    return;
  }

  // GET /path/:leafIndex — Merkle path for provers
  const pathMatch = url.match(/^\/path\/(\d+)$/);
  if (pathMatch && req.method === "GET") {
    const path = tree.proof(BigInt(pathMatch[1]));
    _json(res, 200, path);
    return;
  }

  // GET /commitment/:leafIndex — payment metadata (no preimage)
  const commitMatch = url.match(/^\/commitment\/(\d+)$/);
  if (commitMatch && req.method === "GET") {
    const row = await db.getCommitment(parseInt(commitMatch[1], 10));
    if (!row) { _json(res, 404, { error: "not found" }); return; }
    const { encrypted_preimage: _ep, ...safe } = row;
    _json(res, 200, safe);
    return;
  }

  // POST /preimage/:leafIndex — sender uploads encrypted blob
  const preimageMatch = url.match(/^\/preimage\/(\d+)$/);
  if (preimageMatch && req.method === "POST") {
    const body     = await _readBody(req);
    const { blob } = JSON.parse(body) as { blob: string };
    // Verify decryptable before storing (rejects garbage).
    await decryptPreimage(blob, encKey);
    await db.upsertEncryptedPreimage(parseInt(preimageMatch[1], 10), blob);
    _json(res, 200, { ok: true });
    return;
  }

  // GET /preimage/:leafIndex — sender fetches their blob for local decryption
  if (preimageMatch && req.method === "GET") {
    const row = await db.getCommitment(parseInt(preimageMatch[1], 10));
    if (!row?.encrypted_preimage) { _json(res, 404, { error: "no preimage" }); return; }
    _json(res, 200, { blob: row.encrypted_preimage });
    return;
  }

  _json(res, 404, { error: "not found" });
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function _json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function _readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end",  ()          => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// Public re-exports
// ---------------------------------------------------------------------------

export { PoseidonMerkleTree }         from "./merkle.js";
export { encryptPreimage, decryptPreimage, keyFromHex } from "./preimage.js";
export { commitmentRegistryAbi, invipayCommitmentsAbi } from "./abi.js";

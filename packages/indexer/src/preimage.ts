/**
 * preimage.ts — Client-side encrypted preimage storage.
 *
 * The payment preimage (sender_id, recipient_id, amount, timestamp, salt) is sensitive:
 * it lets anyone who has it reconstruct the commitment and generate a ZK proof.
 *
 * Encryption scheme:
 *   - libsodium secretbox (XSalsa20-Poly1305)
 *   - Key: 32-byte secret derived from the user's wallet signing key (or a server-managed
 *     key for Phase 1 simplicity).
 *   - Nonce: random 24 bytes prepended to the ciphertext.
 *
 * The resulting blob is: base64(nonce || ciphertext).
 * It is stored in the `commitments.encrypted_preimage` column and never logged.
 *
 * Install deps:
 *   pnpm add libsodium-wrappers
 *   pnpm add -D @types/libsodium-wrappers
 *
 * Key derivation (Phase 1 — server-managed key):
 *   Set PREIMAGE_ENCRYPTION_KEY=<64 hex chars> in .env.
 *   Each user has the same server key. Replace with per-user keys in Phase 3.
 */

import sodium from "libsodium-wrappers";

export type Preimage = {
  sender_id:    bigint;
  recipient_id: bigint;
  amount:       bigint;
  timestamp:    bigint;
  salt:         bigint;
};

let _ready = false;

async function ensureReady(): Promise<void> {
  if (!_ready) {
    await sodium.ready;
    _ready = true;
  }
}

/** Encrypt a preimage with the given 32-byte key. Returns a base64 blob. */
export async function encryptPreimage(preimage: Preimage, key: Uint8Array): Promise<string> {
  await ensureReady();
  if (key.length !== sodium.crypto_secretbox_KEYBYTES) {
    throw new Error(`Key must be ${sodium.crypto_secretbox_KEYBYTES} bytes`);
  }

  const plaintext = encodePreimage(preimage);
  const nonce     = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
  const cipher    = sodium.crypto_secretbox_easy(plaintext, nonce, key);

  // Concatenate nonce + ciphertext, encode as base64.
  const combined = new Uint8Array(nonce.length + cipher.length);
  combined.set(nonce);
  combined.set(cipher, nonce.length);
  return sodium.to_base64(combined, sodium.base64_variants.URLSAFE_NO_PADDING);
}

/** Decrypt a blob produced by encryptPreimage. Returns the preimage. */
export async function decryptPreimage(blob: string, key: Uint8Array): Promise<Preimage> {
  await ensureReady();
  const combined = sodium.from_base64(blob, sodium.base64_variants.URLSAFE_NO_PADDING);
  const nonceLen = sodium.crypto_secretbox_NONCEBYTES;
  const nonce    = combined.slice(0, nonceLen);
  const cipher   = combined.slice(nonceLen);

  const plaintext = sodium.crypto_secretbox_open_easy(cipher, nonce, key);
  if (!plaintext) throw new Error("Decryption failed — wrong key or corrupted blob");
  return decodePreimage(plaintext);
}

/** Derive a 32-byte key from a hex string. */
export async function keyFromHex(hex: string): Promise<Uint8Array> {
  await ensureReady();
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length !== 64) throw new Error("Key must be 32 bytes (64 hex chars)");
  return sodium.from_hex(clean);
}

// ---------------------------------------------------------------------------
// Internal serialisation: fixed-width 5×8-byte big-endian encoding (40 bytes)
// ---------------------------------------------------------------------------

function encodePreimage(p: Preimage): Uint8Array {
  const buf = new DataView(new ArrayBuffer(40));
  writeBigUint64(buf, 0,  p.sender_id);
  writeBigUint64(buf, 8,  p.recipient_id);
  writeBigUint64(buf, 16, p.amount);
  writeBigUint64(buf, 24, p.timestamp);
  writeBigUint64(buf, 32, p.salt);
  return new Uint8Array(buf.buffer);
}

function decodePreimage(buf: Uint8Array): Preimage {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    sender_id:    readBigUint64(dv, 0),
    recipient_id: readBigUint64(dv, 8),
    amount:       readBigUint64(dv, 16),
    timestamp:    readBigUint64(dv, 24),
    salt:         readBigUint64(dv, 32),
  };
}

function writeBigUint64(view: DataView, offset: number, value: bigint): void {
  // Clamp to u64 range.
  const hi = Number((value >> 32n) & 0xFFFF_FFFFn);
  const lo = Number(value          & 0xFFFF_FFFFn);
  view.setUint32(offset,     hi, false);
  view.setUint32(offset + 4, lo, false);
}

function readBigUint64(view: DataView, offset: number): bigint {
  const hi = BigInt(view.getUint32(offset,     false));
  const lo = BigInt(view.getUint32(offset + 4, false));
  return (hi << 32n) | lo;
}

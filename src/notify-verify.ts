// Chain-agnostic canonical payload hashing and Merkle commitment verification
// for POST /table/:tablePda/notify (solves IQCoreTeam/iq-gateway#39).
//
// Zero chain SDK imports so Solana and EVM handlers share identical
// canonicalization, leaf/node domain separation, and constant-time checks.

import { createHash, timingSafeEqual } from "node:crypto";

const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const MAX_MERKLE_CHUNK_SIZE = 16 * 1024 * 1024;
const GATEWAY_ROW_FIELDS = new Set([
  "__txSignature",
  "__txHash",
  "__signer",
  "__blockTime",
  "__onChainPath",
]);

export interface OuterNotifyTx {
  txSig: string;
  err: unknown;
  accountKeys: string[];
  isCodeIn: boolean;
  metadata: string;
  onChainPath: string;
  signer?: string;
  blockTime?: number;
}

export function stripGatewayRowFields(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (GATEWAY_ROW_FIELDS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const k of keys) {
    if (obj[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  }
  return `{${parts.join(",")}}`;
}

function sha256Buf(parts: Array<Uint8Array | Buffer>): Buffer {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

// Domain-separated binary SHA-256 chunk Merkle tree:
//   leaf = SHA-256(0x00 || chunk)
//   node = SHA-256(0x01 || left || right)
export function computeChunkMerkleRoot(payload: Uint8Array | Buffer, chunkSize: number): string {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > MAX_MERKLE_CHUNK_SIZE) {
    throw new Error("invalid chunkSize");
  }
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const leafPrefix = Buffer.from([0x00]);
  const nodePrefix = Buffer.from([0x01]);

  let level: Buffer[] = [];
  if (buf.length === 0) {
    level.push(sha256Buf([leafPrefix]));
  } else {
    for (let offset = 0; offset < buf.length; offset += chunkSize) {
      level.push(sha256Buf([leafPrefix, buf.subarray(offset, offset + chunkSize)]));
    }
  }

  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left;
      next.push(sha256Buf([nodePrefix, left, right]));
    }
    level = next;
  }

  return level[0].toString("hex");
}

export function computeCanonicalRoot(
  row: Record<string, unknown> | string | Uint8Array,
  chunkSize?: number,
): string {
  const bytes = typeof row === "string"
    ? Buffer.from(row, "utf8")
    : row instanceof Uint8Array
      ? Buffer.from(row)
      : Buffer.from(canonicalJson(stripGatewayRowFields(row)), "utf8");

  if (chunkSize !== undefined) {
    return computeChunkMerkleRoot(bytes, chunkSize);
  }
  return sha256Buf([bytes]).toString("hex");
}

export function parseMetadataCommitment(
  metadata: string,
): { merkleRoot: string; chunkSize?: number } | { error: string } | null {
  if (!metadata || !metadata.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (!("merkleRoot" in obj) || obj.merkleRoot === undefined || obj.merkleRoot === null) {
    return null;
  }
  if (typeof obj.merkleRoot !== "string" || !SHA256_HEX_RE.test(obj.merkleRoot.trim())) {
    return { error: "invalid on-chain merkleRoot" };
  }
  if ("merkleAlgo" in obj && obj.merkleAlgo !== undefined && obj.merkleAlgo !== "sha256") {
    return { error: "unsupported merkleAlgo" };
  }
  let chunkSize: number | undefined;
  if ("merkleChunkSize" in obj && obj.merkleChunkSize !== undefined) {
    if (
      typeof obj.merkleChunkSize !== "number" ||
      !Number.isSafeInteger(obj.merkleChunkSize) ||
      obj.merkleChunkSize <= 0 ||
      obj.merkleChunkSize > MAX_MERKLE_CHUNK_SIZE
    ) {
      return { error: "invalid merkleChunkSize" };
    }
    chunkSize = obj.merkleChunkSize;
  }
  return {
    merkleRoot: obj.merkleRoot.trim().toLowerCase(),
    ...(chunkSize !== undefined ? { chunkSize } : {}),
  };
}

export function verifyNotifyCommitment(opts: {
  tablePda: string;
  bodyRow: unknown;
  outer: OuterNotifyTx;
}):
  | { ok: false; status: 400 | 403; error: string }
  | { ok: true; fastPath: false }
  | { ok: true; fastPath: true; row: Record<string, unknown> } {
  const { tablePda, bodyRow, outer } = opts;

  // (a) Require finalized on-chain success (meta.err === null).
  if (outer.err !== null && outer.err !== undefined) {
    return { ok: false, status: 400, error: "transaction failed on chain" };
  }

  // (b) Require outer transaction account keys to reference target :tablePda.
  if (!outer.accountKeys.includes(tablePda)) {
    return { ok: false, status: 403, error: "transaction does not reference target table" };
  }

  if (bodyRow === undefined) {
    return { ok: true, fastPath: false };
  }

  if (!bodyRow || typeof bodyRow !== "object" || Array.isArray(bodyRow)) {
    return { ok: false, status: 400, error: "invalid row payload" };
  }

  if (!outer.isCodeIn) {
    return { ok: false, status: 400, error: "transaction has no IQ code_in instruction" };
  }

  // (c) Verify canonical merkleRoot commitment in outer metadata.
  // Absent merkleRoot falls back to fail-closed chain-only decode (b39abf7).
  const commitment = parseMetadataCommitment(outer.metadata);
  if (commitment === null) {
    return { ok: true, fastPath: false };
  }
  if ("error" in commitment) {
    return { ok: false, status: 400, error: commitment.error };
  }

  const candidate = stripGatewayRowFields(bodyRow as Record<string, unknown>);
  const computed = computeCanonicalRoot(canonicalJson(candidate), commitment.chunkSize);
  const expectedBuf = Buffer.from(commitment.merkleRoot, "hex");
  const computedBuf = Buffer.from(computed, "hex");
  if (expectedBuf.length !== computedBuf.length || !timingSafeEqual(expectedBuf, computedBuf)) {
    return { ok: false, status: 403, error: "row merkleRoot mismatch" };
  }

  const verifiedRow: Record<string, unknown> = {
    ...candidate,
    __txSignature: outer.txSig,
  };
  if (outer.signer) verifiedRow.__signer = outer.signer;
  if (typeof outer.blockTime === "number") verifiedRow.__blockTime = outer.blockTime;
  if (typeof outer.onChainPath === "string") verifiedRow.__onChainPath = outer.onChainPath;

  return { ok: true, fastPath: true, row: verifiedRow };
}

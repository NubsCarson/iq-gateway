import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BorshInstructionCoder } from "@coral-xyz/anchor";
import { contract } from "@iqlabs-official/solana-sdk";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import {
  canonicalJson,
  computeCanonicalRoot,
  computeChunkMerkleRoot,
  parseMetadataCommitment,
  stripGatewayRowFields,
  verifyNotifyCommitment,
} from "../src/notify-verify";
import { extractOuterNotifyTx } from "../src/chain/solana/reader";

const PROGRAM_ID = "9KLLchQVJpGkw4jPuUmnvqESdR7mtNCYr3qS4iQLabs";
const coder = new BorshInstructionCoder(contract.IQ_IDL);

function makeSig(seed: number): string {
  const bytes = new Uint8Array(64);
  for (let i = 0; i < 64; i++) bytes[i] = ((seed * 41 + i * 23) & 0xff) || 1;
  return bs58.encode(bytes);
}

function runIsolated(script: string, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "iq-branch6-"));
  const cacheDir = join(root, "cache");
  try {
    const res = Bun.spawnSync([process.execPath, "--eval", script], {
      cwd: process.cwd(),
      env: { ...process.env, CACHE_DIR: cacheDir, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new TextDecoder().decode(res.stdout);
    const stderr = new TextDecoder().decode(res.stderr);
    if (res.exitCode !== 0) {
      throw new Error(`isolated test failed (${res.exitCode}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    }
    return { stdout, stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Chain-agnostic canonical root and Merkle verification", () => {
  test("canonicalJson is key-order independent and strips gateway-injected __ fields", () => {
    const rowA = { b: 2, a: "hello", nested: { z: true, a: [1, { y: 2, x: 1 }] }, __signer: "fake" };
    const rowB = { a: "hello", nested: { a: [1, { x: 1, y: 2 }], z: true }, b: 2, __txSignature: "fake" };

    expect(canonicalJson(stripGatewayRowFields(rowA))).toBe(canonicalJson(stripGatewayRowFields(rowB)));
    expect(computeCanonicalRoot(rowA)).toBe(computeCanonicalRoot(rowB));
    expect(computeCanonicalRoot(rowA)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("computeChunkMerkleRoot produces deterministic domain-separated roots for multi-chunk payloads", () => {
    const payload = Buffer.from("A".repeat(100) + "B".repeat(100) + "C".repeat(50), "utf8");
    const root1 = computeChunkMerkleRoot(payload, 64);
    const root2 = computeChunkMerkleRoot(payload, 64);
    expect(root1).toBe(root2);
    expect(root1).toMatch(/^[0-9a-f]{64}$/);

    // Single-bit tamper changes the root.
    const tampered = Buffer.from(payload);
    tampered[120] ^= 0x01;
    expect(computeChunkMerkleRoot(tampered, 64)).not.toBe(root1);
  });

  test("parseMetadataCommitment handles absent, valid, and malformed commitments", () => {
    expect(parseMetadataCommitment("")).toBeNull();
    expect(parseMetadataCommitment(JSON.stringify({ filename: "a.txt" }))).toBeNull();

    const root = computeCanonicalRoot({ id: "1", body: "hi" });
    expect(parseMetadataCommitment(JSON.stringify({ merkleRoot: root.toUpperCase() }))).toEqual({
      merkleRoot: root,
    });
    expect(parseMetadataCommitment(JSON.stringify({ merkleRoot: root, merkleChunkSize: 3500, merkleAlgo: "sha256" }))).toEqual({
      merkleRoot: root,
      chunkSize: 3500,
    });
    expect("error" in (parseMetadataCommitment(JSON.stringify({ merkleRoot: "not-hex" })) as object)).toBe(true);
    expect("error" in (parseMetadataCommitment(JSON.stringify({ merkleRoot: root, merkleAlgo: "md5" })) as object)).toBe(true);
  });

  test("extractOuterNotifyTx decodes Anchor IQ code_in instruction from v1 and legacy transactions", () => {
    const signer = Keypair.generate().publicKey.toBase58();
    const tablePda = Keypair.generate().publicKey.toBase58();
    const sig = makeSig(601);
    const row = { id: "post-1", com: "hello iq", author: "alice" };
    const root = computeCanonicalRoot(row);
    const metadata = JSON.stringify({ merkleRoot: root });

    const ixData = coder.encode("user_inventory_code_in", {
      on_chain_path: "session-pda-placeholder",
      metadata,
      session: null,
    });

    // Simulate a Solana v1 MessageV1 compiledInstructions payload with loadedAddresses.
    const outer = extractOuterNotifyTx(sig, {
      blockTime: 1795846500,
      meta: {
        err: null,
        loadedAddresses: { writable: [], readonly: [tablePda] },
      },
      transaction: {
        message: {
          staticAccountKeys: [signer, PROGRAM_ID],
          compiledInstructions: [{ programIdIndex: 1, data: ixData }],
        },
      },
    });

    expect(outer.err).toBeNull();
    expect(outer.signer).toBe(signer);
    expect(outer.blockTime).toBe(1795846500);
    expect(outer.isCodeIn).toBe(true);
    expect(outer.onChainPath).toBe("session-pda-placeholder");
    expect(outer.accountKeys).toContain(tablePda);

    const okVerdict = verifyNotifyCommitment({ tablePda, bodyRow: row, outer });
    expect(okVerdict.ok).toBe(true);
    if (okVerdict.ok && okVerdict.fastPath) {
      expect(okVerdict.row.__txSignature).toBe(sig);
      expect(okVerdict.row.__signer).toBe(signer);
      expect(okVerdict.row.com).toBe("hello iq");
    } else {
      throw new Error("expected verified fast path hit");
    }

    // Wrong table PDA rejected with 403.
    const wrongTable = verifyNotifyCommitment({
      tablePda: Keypair.generate().publicKey.toBase58(),
      bodyRow: row,
      outer,
    });
    expect(wrongTable).toEqual({
      ok: false,
      status: 403,
      error: "transaction does not reference target table",
    });

    // Tampered body.row rejected with 403.
    const tamperedVerdict = verifyNotifyCommitment({
      tablePda,
      bodyRow: { ...row, com: "tampered!" },
      outer,
    });
    expect(tamperedVerdict).toEqual({
      ok: false,
      status: 403,
      error: "row merkleRoot mismatch",
    });
  });
});

describe("POST /table/:tablePda/notify verified Merkle fast path (live mock JSON-RPC)", () => {
  test("verifies fast-path hit (1 getTransaction, 0 chunk walks), rejects tampered row and wrong-table spoof without poisoning cache/SSE/FTS5, and preserves fail-closed legacy default", () => {
    runIsolated(`
      import { strict as assert } from "node:assert";
      import { BorshInstructionCoder } from "@coral-xyz/anchor";
      import { contract } from "@iqlabs-official/solana-sdk";
      import { Keypair } from "@solana/web3.js";
      import bs58 from "bs58";
      import { computeCanonicalRoot } from "./src/notify-verify";

      const PROGRAM_ID = "9KLLchQVJpGkw4jPuUmnvqESdR7mtNCYr3qS4iQLabs";
      const coder = new BorshInstructionCoder(contract.IQ_IDL);

      function makeSig(seed) {
        const bytes = new Uint8Array(64);
        for (let i = 0; i < 64; i++) bytes[i] = ((seed * 53 + i * 13) & 0xff) || 1;
        return bs58.encode(bytes);
      }

      const signerA = Keypair.generate().publicKey.toBase58();
      const tableA = Keypair.generate().publicKey.toBase58();
      const tableB = Keypair.generate().publicKey.toBase58();
      const recentBlockhash = Keypair.generate().publicKey.toBase58();

      const fastRow = { id: "fast-1", com: "merkleverifiedunique777", author: "alice" };
      const fastSig = makeSig(701);
      const fastChunkRow = { id: "chunk-1", com: "chunkedmerkleunique888_" + "x".repeat(200), author: "bob" };
      const fastChunkSig = makeSig(702);
      const wrongTableSig = makeSig(703);
      const failedTxSig = makeSig(704);
      const legacyRow = { id: "legacy-1", com: "real_onchain_legacy_body" };
      const legacySig = makeSig(705);

      function makeRpcTx({ sig, signer, tablePda, metadata, onChainPath = "", err = null }) {
        const ixData = bs58.encode(coder.encode("user_inventory_code_in", {
          on_chain_path: onChainPath,
          metadata,
          session: null,
        }));
        return {
          slot: 474848000,
          blockTime: 1795847000,
          meta: {
            err,
            fee: 5000,
            preBalances: [1000000, 0, 0],
            postBalances: [995000, 0, 0],
            innerInstructions: [],
            logMessages: [],
            preTokenBalances: [],
            postTokenBalances: [],
            rewards: [],
            loadedAddresses: { writable: [], readonly: [] },
          },
          transaction: {
            signatures: [sig],
            message: {
              header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 2 },
              accountKeys: [signer, tablePda, PROGRAM_ID],
              recentBlockhash,
              instructions: [{ programIdIndex: 2, accounts: [0, 1], data: ixData }],
            },
          },
          version: "legacy",
        };
      }

      const txStore = new Map([
        [fastSig, makeRpcTx({
          sig: fastSig,
          signer: signerA,
          tablePda: tableA,
          onChainPath: "SessionPdaNoWalkNeeded1111111111111111111111",
          metadata: JSON.stringify({ merkleRoot: computeCanonicalRoot(fastRow) }),
        })],
        [fastChunkSig, makeRpcTx({
          sig: fastChunkSig,
          signer: signerA,
          tablePda: tableA,
          onChainPath: "ChunkSessionPdaNoWalkNeeded11111111111111111",
          metadata: JSON.stringify({
            merkleRoot: computeCanonicalRoot(fastChunkRow, 64),
            merkleChunkSize: 64,
            merkleAlgo: "sha256",
          }),
        })],
        [wrongTableSig, makeRpcTx({
          sig: wrongTableSig,
          signer: signerA,
          tablePda: tableB,
          onChainPath: "OtherTableSession111111111111111111111111111",
          metadata: JSON.stringify({ merkleRoot: computeCanonicalRoot({ id: "cross-1", com: "poisonedcrosstable999" }) }),
        })],
        [failedTxSig, makeRpcTx({
          sig: failedTxSig,
          signer: signerA,
          tablePda: tableA,
          onChainPath: "FailedTxSession11111111111111111111111111111",
          metadata: JSON.stringify({ merkleRoot: computeCanonicalRoot({ id: "fail-1", com: "failedtxpoison999" }) }),
          err: { InstructionError: [0, { Custom: 1 }] },
        })],
        [legacySig, makeRpcTx({
          sig: legacySig,
          signer: signerA,
          tablePda: tableA,
          onChainPath: "",
          metadata: JSON.stringify({ data: JSON.stringify(legacyRow) }),
        })],
      ]);

      const rpcCalls = [];
      const rpcServer = Bun.serve({
        port: 0,
        async fetch(req) {
          const body = await req.json();
          const handleOne = (item) => {
            rpcCalls.push({ method: item.method, params: item.params });
            if (item.method === "getTransaction") {
              const sig = item.params?.[0];
              return { jsonrpc: "2.0", id: item.id, result: txStore.get(sig) ?? null };
            }
            if (item.method === "getSignaturesForAddress") {
              return { jsonrpc: "2.0", id: item.id, result: [] };
            }
            if (item.method === "getAccountInfo") {
              return { jsonrpc: "2.0", id: item.id, result: { context: { slot: 474848000 }, value: null } };
            }
            return { jsonrpc: "2.0", id: item.id, result: null };
          };
          const out = Array.isArray(body) ? body.map(handleOne) : handleOne(body);
          return Response.json(out);
        },
      });

      try {
        process.env.SOLANA_RPC_ENDPOINT = "http://127.0.0.1:" + rpcServer.port;
        delete process.env.HELIUS_API_KEY;
        delete process.env.HELIUS_API_KEYS;

        const { tableRouter, rowsCache, sliceCache } = await import("./src/routes/table");
        const { searchCatalog } = await import("./src/cache/catalog");
        const { initCacheStore } = await import("./src/cache/store");
        await initCacheStore();

        // Seed head page for tableA so notify prepends into it.
        const seedRes = await tableRouter.request("/" + tableA + "/rows?limit=10");
        assert.equal(seedRes.status, 200);
        rpcCalls.length = 0;

        // 1) Tampered body.row -> 403 rejected, 0 poisoning of cache or FTS5.
        const tamperedRes = await tableRouter.request("/" + tableA + "/notify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            txSignature: fastSig,
            row: { id: "fast-1", com: "EVIL_TAMPERED_PAYLOAD_123", author: "mallory" },
          }),
        });
        assert.equal(tamperedRes.status, 403);
        assert.equal(rpcCalls.filter((c) => c.method === "getTransaction").length, 1);
        assert.equal(rpcCalls.filter((c) => c.method === "getSignaturesForAddress").length, 0);
        const rowsAfterTamper = await (await tableRouter.request("/" + tableA + "/rows?limit=10")).json();
        assert.equal(rowsAfterTamper.rows.length, 0);
        assert.equal((await searchCatalog("EVIL_TAMPERED_PAYLOAD_123")).length, 0);

        // 2) Cross-table spoof (tx belongs to tableB, posted to tableA) -> 403 rejected!
        rpcCalls.length = 0;
        const crossRes = await tableRouter.request("/" + tableA + "/notify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            txSignature: wrongTableSig,
            row: { id: "cross-1", com: "poisonedcrosstable999" },
          }),
        });
        assert.equal(crossRes.status, 403);
        // Also rejected when body.row is omitted!
        const crossNoRowRes = await tableRouter.request("/" + tableA + "/notify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ txSignature: wrongTableSig }),
        });
        assert.equal(crossNoRowRes.status, 403);
        assert.equal((await searchCatalog("poisonedcrosstable999")).length, 0);

        // 3) Failed on-chain tx (meta.err !== null) -> 400 rejected!
        const failRes = await tableRouter.request("/" + tableA + "/notify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            txSignature: failedTxSig,
            row: { id: "fail-1", com: "failedtxpoison999" },
          }),
        });
        assert.equal(failRes.status, 400);
        assert.equal((await searchCatalog("failedtxpoison999")).length, 0);

        // 4) Verified Merkle fast-path hit (flat SHA-256 root): 1 getTransaction, 0 chunk walks!
        // Note: client passes spoofed __signer="Mallory"; gateway MUST overwrite with on-chain signerA.
        rpcCalls.length = 0;
        const fastRes = await tableRouter.request("/" + tableA + "/notify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            txSignature: fastSig,
            row: { ...fastRow, __signer: "SpoofedSigner" },
          }),
        });
        assert.equal(fastRes.status, 200);
        const fastJson = await fastRes.json();
        assert.equal(fastJson.ok, true);
        assert.equal(fastJson.cached, true);
        assert.equal(fastJson.verifiedFastPath, true);
        assert.equal(rpcCalls.filter((c) => c.method === "getTransaction").length, 1, "expected exactly 1 outer getTransaction");
        assert.equal(rpcCalls.filter((c) => c.method === "getSignaturesForAddress").length, 0, "expected 0 chunk walks");

        const rowsAfterFast = await (await tableRouter.request("/" + tableA + "/rows?limit=10")).json();
        assert.equal(rowsAfterFast.rows.length, 1);
        assert.equal(rowsAfterFast.rows[0].com, "merkleverifiedunique777");
        assert.equal(rowsAfterFast.rows[0].__signer, signerA);
        assert.equal(rowsAfterFast.rows[0].__txSignature, fastSig);

        // Wait briefly for async FTS5 catalog ingest and verify indexed.
        await new Promise((r) => setTimeout(r, 50));
        const ftsHits = await searchCatalog("merkleverifiedunique777");
        assert.equal(ftsHits.some((h) => h.id === fastSig), true);

        // 5) Verified Merkle fast-path hit with chunked Merkle tree (merkleChunkSize=64): 1 getTransaction, 0 chunk walks!
        rpcCalls.length = 0;
        const chunkRes = await tableRouter.request("/" + tableA + "/notify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ txSignature: fastChunkSig, row: fastChunkRow }),
        });
        assert.equal(chunkRes.status, 200);
        assert.equal((await chunkRes.json()).verifiedFastPath, true);
        assert.equal(rpcCalls.filter((c) => c.method === "getTransaction").length, 1);
        assert.equal(rpcCalls.filter((c) => c.method === "getSignaturesForAddress").length, 0);

        // 6) Legacy tx WITHOUT merkleRoot keeps b39abf7 fail-closed default: ignores spoofed body.row AND reuses fetched tx (1 RPC)!
        rpcCalls.length = 0;
        const legacyRes = await tableRouter.request("/" + tableA + "/notify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            txSignature: legacySig,
            row: { id: "legacy-1", com: "SPOOFED_LEGACY_ROW_MUST_BE_IGNORED" },
          }),
        });
        assert.equal(legacyRes.status, 200);
        const legacyJson = await legacyRes.json();
        assert.equal(legacyJson.verifiedFastPath, undefined);
        assert.equal(rpcCalls.filter((c) => c.method === "getTransaction").length, 1, "legacy fallback must reuse fetched tx (1 getTransaction)");
        const rowsAfterLegacy = await (await tableRouter.request("/" + tableA + "/rows?limit=10")).json();
        assert.equal(rowsAfterLegacy.rows.some((r) => r.com === "SPOOFED_LEGACY_ROW_MUST_BE_IGNORED"), false);
        assert.equal(rowsAfterLegacy.rows.some((r) => r.com === "real_onchain_legacy_body"), true);
      } finally {
        rpcServer.stop(true);
      }
      process.exit(0);
    `);
  });
});

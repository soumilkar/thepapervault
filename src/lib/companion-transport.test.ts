/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CompanionKeyMismatchError,
  PQ_TRANSPORT_ALGORITHM,
  decryptCompanionRequest,
  decryptStreamChunk,
  deriveServerTransportIdentityForTest,
  encryptCompanionRequestWithServerKey,
  encryptStreamChunk,
  getServerTransportPublicKey,
  importServerTransportPublicKey,
} from "@/lib/companion-transport";

describe("Post-Quantum Hybrid Companion Transport (Protocol v3: ML-KEM-1024 + ECDH P-256)", () => {
  it("exposes a valid ML-KEM-1024 + ECDH P-256 server public key descriptor", async () => {
    const keyInfo = await getServerTransportPublicKey();
    assert.equal(keyInfo.v, 3);
    assert.equal(keyInfo.alg, PQ_TRANSPORT_ALGORITHM);
    assert.match(keyInfo.kid, /^[0-9a-f]{16}$/);
    assert.equal(Buffer.from(keyInfo.pub, "base64").byteLength, 65); // uncompressed P-256
    assert.equal(Buffer.from(keyInfo.pqPub, "base64").byteLength, 1568); // ML-KEM-1024 pk
  });

  it("round-trips encrypted requests and sequenced encrypted stream chunks", async () => {
    const serverPubRes = await getServerTransportPublicKey();
    const clientServerKey = await importServerTransportPublicKey(serverPubRes);
    const accessToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test-token.sig";

    const originalPayload = {
      message: "How did I feel about the rain last week?",
      history: [{ role: "user", content: "Hello Companion" }],
      diaryContext: "Private diary context snippet",
    };

    const { envelope, transportKey: clientTransportKey } =
      await encryptCompanionRequestWithServerKey(clientServerKey, accessToken, originalPayload);

    assert.equal(envelope.v, 3);
    assert.equal(envelope.kid, serverPubRes.kid);
    assert.equal(Buffer.from(envelope.pqCt, "base64").byteLength, 1568);
    assert.equal(Buffer.from(envelope.epk, "base64").byteLength, 65);
    assert.equal(Buffer.from(envelope.salt, "base64").byteLength, 32);
    assert.equal(Buffer.from(envelope.iv, "base64").byteLength, 12);

    const decrypted = await decryptCompanionRequest(accessToken, envelope);
    assert.deepEqual(decrypted.payload, originalPayload);
    assert.equal(decrypted.ts, envelope.ts);

    // Server encrypts response chunks, client decrypts them in sequence
    const chunks = ["Rain ", "often ", "brings ", "calm reflection."];
    for (let seq = 0; seq < chunks.length; seq++) {
      const frame = await encryptStreamChunk(
        decrypted.transportKey,
        decrypted.ts,
        seq,
        chunks[seq],
      );
      const plainChunk = await decryptStreamChunk(clientTransportKey, envelope.ts, seq, frame);
      assert.equal(plainChunk, chunks[seq]);
    }
  });

  it("rejects tampering, wrong bearer tokens, expired timestamps, key mismatches, and reordered chunks", async () => {
    const serverPubRes = await getServerTransportPublicKey();
    const clientServerKey = await importServerTransportPublicKey(serverPubRes);
    const accessToken = "valid-session-access-token-123";

    const { envelope, transportKey } = await encryptCompanionRequestWithServerKey(
      clientServerKey,
      accessToken,
      { message: "Sensitive entry" },
    );

    // 1. Wrong access token (bound into HKDF IKM via SHA3-512)
    await assert.rejects(() => decryptCompanionRequest("stolen-or-different-token", envelope));

    // 2. Tampered ML-KEM-1024 ciphertext
    const badPqCt = Buffer.from(envelope.pqCt, "base64");
    badPqCt[10] ^= 0xff;
    await assert.rejects(() =>
      decryptCompanionRequest(accessToken, { ...envelope, pqCt: badPqCt.toString("base64") }),
    );

    // 3. Tampered AES-GCM ciphertext
    const badCt = Buffer.from(envelope.ct, "base64");
    badCt[badCt.length - 1] ^= 0x01;
    await assert.rejects(() =>
      decryptCompanionRequest(accessToken, { ...envelope, ct: badCt.toString("base64") }),
    );

    // 4. Expired timestamp outside 5-minute replay window
    await assert.rejects(
      () =>
        decryptCompanionRequest(accessToken, {
          ...envelope,
          ts: Date.now() - 10 * 60 * 1000,
        }),
      /expired|invalid/i,
    );

    // 5. Rotated / mismatched server kid throws CompanionKeyMismatchError
    await assert.rejects(
      () =>
        decryptCompanionRequest(accessToken, {
          ...envelope,
          kid: "0000000000000000",
        }),
      (err: unknown) => err instanceof CompanionKeyMismatchError,
    );

    // 6. Out-of-order stream frame must fail
    const frame0 = await encryptStreamChunk(transportKey, envelope.ts, 0, "first");
    await assert.rejects(
      () => decryptStreamChunk(transportKey, envelope.ts, 1, frame0),
      /sequence mismatch/i,
    );

    // 7. Reject malformed server public key sizes
    await assert.rejects(
      () =>
        importServerTransportPublicKey({
          ...serverPubRes,
          pqPub: Buffer.alloc(32).toString("base64"),
        }),
      /Invalid ML-KEM-1024/,
    );
  });

  it("derives identical rotating ML-KEM-1024 + ECDH P-256 keys across serverless routes when a server secret is present", async () => {
    const secret = "sb_secret_deterministic_test_secret_value_12345";
    const idA = await deriveServerTransportIdentityForTest(secret, 42);
    const idB = await deriveServerTransportIdentityForTest(secret, 42);
    const idNextEpoch = await deriveServerTransportIdentityForTest(secret, 43);

    // Same secret + same epoch => identical across isolates
    assert.equal(idA.kid, idB.kid);
    assert.equal(idA.pub, idB.pub);
    assert.equal(idA.pqPub, idB.pqPub);
    assert.equal(Buffer.from(idA.pub, "base64").byteLength, 65);
    assert.equal(Buffer.from(idA.pqPub, "base64").byteLength, 1568);

    // Different epoch => rotates cleanly
    assert.notEqual(idA.kid, idNextEpoch.kid);

    // End-to-end encrypt with GET /api/companion-stream request env and decrypt on POST /api/voice-transcribe request env
    const makeRuntimeReq = (url: string) =>
      Object.assign(new Request(url), {
        runtime: { cloudflare: { env: { SUPABASE_SECRET_KEY: secret } } },
      });

    const companionReq = makeRuntimeReq("https://example.test/api/companion-stream");
    const voiceReq = makeRuntimeReq("https://example.test/api/voice-transcribe");

    const pubFromCompanion = await getServerTransportPublicKey(companionReq);
    const pubFromVoice = await getServerTransportPublicKey(voiceReq);
    assert.equal(pubFromCompanion.kid, pubFromVoice.kid);

    const clientKey = await importServerTransportPublicKey(pubFromCompanion);
    const token = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig";
    const { envelope, transportKey } = await encryptCompanionRequestWithServerKey(
      clientKey,
      token,
      {
        audioBase64: "UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=",
        mimeType: "audio/wav",
      },
    );

    const decrypted = await decryptCompanionRequest(token, envelope, voiceReq);
    assert.deepEqual(decrypted.payload, {
      audioBase64: "UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=",
      mimeType: "audio/wav",
    });

    const frame = await encryptStreamChunk(
      decrypted.transportKey,
      decrypted.ts,
      0,
      '{"text":"hello"}',
    );
    const plain = await decryptStreamChunk(transportKey, envelope.ts, 0, frame);
    assert.equal(plain, '{"text":"hello"}');
  });
});

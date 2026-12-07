import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  __resetSessionSecurityStateForTests,
  enforceSessionBinding,
  extractUserAgentFamily,
  getSessionKeyFromClaims,
  isCrossSiteApiRequest,
  isRevoked,
  parseJwtClaims,
  revokeAllUserSessions,
  revokeSessionKey,
  revokeTokenHash,
  sha256Base64Url,
  verifyDpopProofHeader,
} from "./session-security";
import {
  createSignedProxyDownloadUrl,
  signServerIntegrityRecord,
  verifyServerIntegrityRecord,
  verifySignedProxyDownloadUrl,
} from "./b2-storage";
import {
  clearCryptoCache,
  decryptText,
  deriveDataKey,
  encryptText,
  generatePqSalt,
  zeroizeVaultKey,
} from "./crypto";

function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function generateTestDpopKeyPair() {
  const kp = (await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const rawJwk = await globalThis.crypto.subtle.exportKey("jwk", kp.publicKey);
  return {
    privateKey: kp.privateKey,
    publicJwk: {
      kty: rawJwk.kty,
      crv: rawJwk.crv,
      x: rawJwk.x,
      y: rawJwk.y,
    },
  };
}

async function signTestDpopProof(params: {
  privateKey: CryptoKey;
  publicJwk: Record<string, unknown>;
  method: string;
  pathname: string;
  accessToken: string;
  jti?: string;
  iat?: number;
}): Promise<string> {
  const ath = await sha256Base64Url(params.accessToken);
  const payload = {
    v: 1,
    htm: params.method.toUpperCase(),
    htu: params.pathname,
    iat: params.iat ?? Math.floor(Date.now() / 1000),
    jti: params.jti ?? `nonce_${Math.random().toString(36).slice(2)}_${Date.now()}`,
    ath,
    jwk: params.publicJwk,
  };
  const payloadB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await globalThis.crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    params.privateKey,
    new TextEncoder().encode(payloadB64),
  );
  return `${payloadB64}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = bytesToBase64Url(
    new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })),
  );
  const body = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${header}.${body}.fakesig`;
}

describe("Anti-Session-Hijacking & DPoP Device Binding", () => {
  beforeEach(() => {
    __resetSessionSecurityStateForTests();
  });

  it("verifies valid DPoP proofs and rejects jti replays, path/method tampering, and wrong tokens", async () => {
    const device = await generateTestDpopKeyPair();
    const token = makeFakeJwt({
      sub: "user-1",
      sid: "sess-1",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const proof = await signTestDpopProof({
      privateKey: device.privateKey,
      publicJwk: device.publicJwk,
      method: "POST",
      pathname: "/api/storage-proxy",
      accessToken: token,
      jti: "unique-jti-123456",
    });

    const first = await verifyDpopProofHeader({
      proofHeader: proof,
      method: "POST",
      pathname: "/api/storage-proxy",
      accessToken: token,
    });
    assert.equal(first.valid, true);
    assert.ok(first.jkt);

    // Exact replay with same jti must fail
    const replay = await verifyDpopProofHeader({
      proofHeader: proof,
      method: "POST",
      pathname: "/api/storage-proxy",
      accessToken: token,
    });
    assert.equal(replay.valid, false);
    assert.match(replay.reason || "", /replay/i);

    // Wrong HTTP method or path must fail
    const freshProof = await signTestDpopProof({
      privateKey: device.privateKey,
      publicJwk: device.publicJwk,
      method: "POST",
      pathname: "/api/storage-proxy",
      accessToken: token,
    });
    const wrongMethod = await verifyDpopProofHeader({
      proofHeader: freshProof,
      method: "GET",
      pathname: "/api/storage-proxy",
      accessToken: token,
    });
    assert.equal(wrongMethod.valid, false);

    const wrongToken = await verifyDpopProofHeader({
      proofHeader: freshProof,
      method: "POST",
      pathname: "/api/storage-proxy",
      accessToken: token + "tampered",
    });
    assert.equal(wrongToken.valid, false);
  });

  it("detects stolen Bearer JWT replayed from another device or without DPoP key and auto-revokes session", async () => {
    const victimDevice = await generateTestDpopKeyPair();
    const attackerDevice = await generateTestDpopKeyPair();
    const token = makeFakeJwt({
      sub: "user-victim",
      sid: "sid-victim-1",
      iat: Math.floor(Date.now() / 1000),
    });
    const tokenHash = await sha256Base64Url(token);
    const claims = parseJwtClaims(token);
    const sessionKey = getSessionKeyFromClaims("user-victim", claims);
    const victimUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

    // 1. Legitimate client binds the session to victimDevice's non-extractable key
    const p1 = await signTestDpopProof({
      privateKey: victimDevice.privateKey,
      publicJwk: victimDevice.publicJwk,
      method: "POST",
      pathname: "/api/storage-proxy",
      accessToken: token,
    });
    const bindRes = await enforceSessionBinding({
      sessionKey,
      userId: "user-victim",
      tokenHash,
      accessToken: token,
      method: "POST",
      pathname: "/api/storage-proxy",
      proofHeader: p1,
      userAgent: victimUa,
    });
    assert.equal(bindRes.ok, true);

    // 2. Legitimate second request from same device succeeds
    const p2 = await signTestDpopProof({
      privateKey: victimDevice.privateKey,
      publicJwk: victimDevice.publicJwk,
      method: "POST",
      pathname: "/api/companion-stream",
      accessToken: token,
    });
    const secondRes = await enforceSessionBinding({
      sessionKey,
      userId: "user-victim",
      tokenHash,
      accessToken: token,
      method: "POST",
      pathname: "/api/companion-stream",
      proofHeader: p2,
      userAgent: victimUa,
    });
    assert.equal(secondRes.ok, true);

    // 3. Attacker steals JWT and signs with attackerDevice's key -> rejected & session auto-revoked!
    const attackerProof = await signTestDpopProof({
      privateKey: attackerDevice.privateKey,
      publicJwk: attackerDevice.publicJwk,
      method: "POST",
      pathname: "/api/storage-proxy",
      accessToken: token,
    });
    const hijackRes = await enforceSessionBinding({
      sessionKey,
      userId: "user-victim",
      tokenHash,
      accessToken: token,
      method: "POST",
      pathname: "/api/storage-proxy",
      proofHeader: attackerProof,
      userAgent: victimUa,
    });
    assert.equal(hijackRes.ok, false);
    assert.equal(hijackRes.hijackDetected, true);
    assert.equal(isRevoked(tokenHash, sessionKey, "user-victim", claims?.iat), true);
  });

  it("immediately revokes a bound session when a forged or malformed X-PV-DPoP proof is sent", async () => {
    const victimDevice = await generateTestDpopKeyPair();
    const token = makeFakeJwt({
      sub: "user-forged",
      sid: "sid-forged-1",
      iat: Math.floor(Date.now() / 1000),
    });
    const tokenHash = await sha256Base64Url(token);
    const claims = parseJwtClaims(token);
    const sessionKey = getSessionKeyFromClaims("user-forged", claims);
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36";

    const validProof = await signTestDpopProof({
      privateKey: victimDevice.privateKey,
      publicJwk: victimDevice.publicJwk,
      method: "POST",
      pathname: "/api/storage-proxy",
      accessToken: token,
    });
    const bindRes = await enforceSessionBinding({
      sessionKey,
      userId: "user-forged",
      tokenHash,
      accessToken: token,
      method: "POST",
      pathname: "/api/storage-proxy",
      proofHeader: validProof,
      userAgent: ua,
    });
    assert.equal(bindRes.ok, true);

    // Attacker sends a malformed/forged DPoP header on the bound session -> must reject AND revoke
    const forgedRes = await enforceSessionBinding({
      sessionKey,
      userId: "user-forged",
      tokenHash,
      accessToken: token,
      method: "POST",
      pathname: "/api/storage-proxy",
      proofHeader: "eyJ2IjoxfQ.forgedsignature",
      userAgent: ua,
    });
    assert.equal(forgedRes.ok, false);
    assert.equal(forgedRes.hijackDetected, true);
    assert.equal(isRevoked(tokenHash, sessionKey, "user-forged", claims?.iat), true);
  });

  it("detects cross-client User-Agent family replay and revokes session", async () => {
    const device = await generateTestDpopKeyPair();
    const token = makeFakeJwt({
      sub: "user-2",
      sid: "sid-ua-1",
      iat: Math.floor(Date.now() / 1000),
    });
    const tokenHash = await sha256Base64Url(token);
    const sessionKey = "sid:sid-ua-1";

    assert.equal(
      extractUserAgentFamily("Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130.0 Safari/537.36"),
      "chromium:mac",
    );
    assert.equal(extractUserAgentFamily("curl/8.5.0"), "cli:other");

    const p1 = await signTestDpopProof({
      privateKey: device.privateKey,
      publicJwk: device.publicJwk,
      method: "POST",
      pathname: "/api/storage-proxy",
      accessToken: token,
    });
    const res1 = await enforceSessionBinding({
      sessionKey,
      userId: "user-2",
      tokenHash,
      accessToken: token,
      method: "POST",
      pathname: "/api/storage-proxy",
      proofHeader: p1,
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130.0 Safari/537.36",
    });
    assert.equal(res1.ok, true);

    const p2 = await signTestDpopProof({
      privateKey: device.privateKey,
      publicJwk: device.publicJwk,
      method: "POST",
      pathname: "/api/storage-proxy",
      accessToken: token,
    });
    const res2 = await enforceSessionBinding({
      sessionKey,
      userId: "user-2",
      tokenHash,
      accessToken: token,
      method: "POST",
      pathname: "/api/storage-proxy",
      proofHeader: p2,
      userAgent: "curl/8.5.0",
    });
    assert.equal(res2.ok, false);
    assert.equal(res2.hijackDetected, true);
  });

  it("supports immediate single-session and global all-device revocation", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    revokeTokenHash("tok-hash-1");
    assert.equal(isRevoked("tok-hash-1", "sid:ok", "u1", nowSec), true);

    revokeSessionKey("sid:revoked-2");
    assert.equal(isRevoked("tok-hash-other", "sid:revoked-2", "u1", nowSec), true);

    revokeAllUserSessions("u-global", nowSec * 1000);
    assert.equal(isRevoked("any-tok", "sid:any", "u-global", nowSec), true);
    assert.equal(isRevoked("any-tok", "sid:any", "u-global", nowSec + 10), false);
  });

  it("blocks cross-site API requests via Sec-Fetch-Site and mismatched Origin headers", () => {
    const crossSiteFetch = new Request("https://thepapervault.vercel.app/api/storage-proxy", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    });
    assert.equal(isCrossSiteApiRequest(crossSiteFetch), true);

    const evilOrigin = new Request("https://thepapervault.vercel.app/api/storage-proxy", {
      method: "POST",
      headers: {
        origin: "https://evil-attacker.example",
        host: "thepapervault.vercel.app",
      },
    });
    assert.equal(isCrossSiteApiRequest(evilOrigin), true);

    const nullOrigin = new Request("https://thepapervault.vercel.app/api/storage-proxy", {
      method: "POST",
      headers: {
        origin: "null",
        host: "thepapervault.vercel.app",
      },
    });
    assert.equal(isCrossSiteApiRequest(nullOrigin), true);

    const legitSameOrigin = new Request("http://localhost:3000/api/storage-proxy", {
      method: "POST",
      headers: {
        origin: "https://preview.run.app",
        "x-forwarded-host": "preview.run.app",
        "sec-fetch-site": "same-origin",
      },
    });
    assert.equal(isCrossSiteApiRequest(legitSameOrigin), false);

    // Reverse proxy that rewrites Host to localhost:3000 without X-Forwarded-Host:
    // browser-enforced `Sec-Fetch-Site: same-origin` must still be allowed.
    const reverseProxiedSameOrigin = new Request("http://localhost:3000/api/storage-proxy", {
      method: "POST",
      headers: {
        origin: "https://ais-dev-example.run.app",
        host: "localhost:3000",
        "sec-fetch-site": "same-origin",
      },
    });
    assert.equal(isCrossSiteApiRequest(reverseProxiedSameOrigin), false);

    const forwardedHostAllowed = new Request("http://localhost:3000/api/storage-proxy", {
      method: "POST",
      headers: {
        origin: "https://custom.domain.example",
        forwarded: 'for=203.0.113.1;proto=https;host="custom.domain.example"',
      },
    });
    assert.equal(isCrossSiteApiRequest(forwardedHostAllowed), false);
  });
});

describe("Signed Proxy Download URLs & Internal Path Protection", () => {
  it("refuses to sign or verify internal system paths and tampered signatures", async () => {
    const req = new Request("https://thepapervault.vercel.app/api/storage-proxy");

    await assert.rejects(
      () => createSignedProxyDownloadUrl(req, "media", "_vault_lockout/usr_123.json"),
      /Refusing to sign internal storage path/,
    );
    await assert.rejects(
      () => createSignedProxyDownloadUrl(req, "media", "user123/security-questions.bin"),
      /Refusing to sign internal storage path/,
    );

    const validUrl = await createSignedProxyDownloadUrl(req, "media", "user123/photo.bin", 300);
    const parsed = new URL(validUrl, "https://thepapervault.vercel.app");
    const exp = parsed.searchParams.get("exp")!;
    const sig = parsed.searchParams.get("sig")!;

    assert.equal(
      await verifySignedProxyDownloadUrl(req, "media", "user123/photo.bin", exp, sig),
      true,
    );
    // Tampered path or bucket must fail
    assert.equal(
      await verifySignedProxyDownloadUrl(req, "media", "otheruser/photo.bin", exp, sig),
      false,
    );
    assert.equal(
      await verifySignedProxyDownloadUrl(req, "gallery", "user123/photo.bin", exp, sig),
      false,
    );
    // Internal path must always fail even with arbitrary sig
    assert.equal(
      await verifySignedProxyDownloadUrl(
        req,
        "media",
        "_security_panel_challenge/u1.bin",
        exp,
        sig,
      ),
      false,
    );
  });

  it("signs and verifies server integrity records and rejects tampering or domain swaps", async () => {
    const req = new Request("https://thepapervault.vercel.app/api/storage-proxy");
    const lockoutPayload = JSON.stringify({
      userId: "u-123",
      failedAttempts: 5,
      lockedUntil: 1999999999000,
    });
    const sig = await signServerIntegrityRecord("vault-lockout", lockoutPayload, req);
    assert.ok(sig.length > 20);

    assert.equal(
      await verifyServerIntegrityRecord("vault-lockout", lockoutPayload, sig, req),
      true,
    );
    // Tampering with failedAttempts or lockedUntil must fail verification
    const tamperedPayload = JSON.stringify({
      userId: "u-123",
      failedAttempts: 0,
      lockedUntil: 0,
    });
    assert.equal(
      await verifyServerIntegrityRecord("vault-lockout", tamperedPayload, sig, req),
      false,
    );
    // Cross-domain reuse must fail verification
    assert.equal(
      await verifyServerIntegrityRecord("security-questions", lockoutPayload, sig, req),
      false,
    );
  });
});

describe("Post-Quantum Vault Key Zeroization on Lock", () => {
  it("wipes ML-KEM-1024 key material from memory upon lock/zeroize so decryption fails", async () => {
    const salt = generatePqSalt();
    const key = await deriveDataKey("strong-passphrase-test-123", salt);
    const { ct, iv } = await encryptText(key, "Top secret diary thought");

    const plainBeforeLock = await decryptText(key, ct, iv);
    assert.equal(plainBeforeLock, "Top secret diary thought");

    // Simulate vault lock zeroization
    zeroizeVaultKey(key);
    clearCryptoCache();

    // After zeroization, the zeroized CryptoKey handle can no longer decrypt PQ envelopes
    await assert.rejects(() => decryptText(key, ct, iv));
  });
});

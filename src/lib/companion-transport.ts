// Post-Quantum Hybrid End-to-End Authenticated Transport Envelope (Protocol v3)
// Suite: NIST FIPS 203 ML-KEM-1024 (Level 5) + Ephemeral ECDH P-256 + HKDF-SHA-512 + SHA3-512 + AES-256-GCM
//
// Protects AI Companion prompts, diary context, chat history, handwriting OCR images, and streamed replies
// against Harvest-Now-Decrypt-Later quantum adversaries, network interception, TLS-terminating middleboxes,
// header/token capture, tampering, and replay attacks.

import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { sha3_512 } from "@noble/hashes/sha3.js";
import { boundApiFetch } from "@/lib/session-binding";
import { cleanSupabaseEnvValue } from "@/lib/supabase-fetch";

const enc = new TextEncoder();
const dec = new TextDecoder();

const buf = (v: Uint8Array): BufferSource => v as unknown as BufferSource;

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 minutes anti-replay window
const ML_KEM_1024_PUB_BYTES = 1568;
const ML_KEM_1024_CT_BYTES = 1568;

export const PQ_TRANSPORT_ALGORITHM = "ML-KEM-1024+ECDH-P256-HKDF-SHA512-AES256GCM";

export interface ServerTransportPublicKeyResponse {
  v: 3;
  alg: string;
  kid: string;
  pub: string;
  pqPub: string;
}

export interface EncryptedCompanionEnvelope {
  v: 3;
  kid: string;
  epk: string;
  pqCt: string;
  ts: number;
  salt: string;
  iv: string;
  ct: string;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function bytesToB64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== "undefined") {
    return Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("base64");
  }
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < view.length; i += chunkSize) {
    parts.push(String.fromCharCode(...view.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(""));
}

function b64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const b = Buffer.from(b64, "base64");
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

// ============================================================================
// Pure-BigInt NIST P-256 base-point scalar multiplication (zero external deps)
// Used only on the server to derive a deterministic, 6-hour rotating non-extractable
// ECDH P-256 identity across stateless serverless instances & API routes.
// ============================================================================
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const P256_GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;

function modP(a: bigint): bigint {
  const r = a % P256_P;
  return r >= 0n ? r : r + P256_P;
}

function powModP(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = modP(base);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % P256_P;
    b = (b * b) % P256_P;
    e >>= 1n;
  }
  return result;
}

function invModP(a: bigint): bigint {
  return powModP(a, P256_P - 2n);
}

type AffinePoint = { x: bigint; y: bigint } | null;

function p256Double(pt: AffinePoint): AffinePoint {
  if (!pt || pt.y === 0n) return null;
  // lambda = (3x^2 - 3) / (2y) mod p
  const num = modP(3n * pt.x * pt.x - 3n);
  const den = invModP(modP(2n * pt.y));
  const lambda = modP(num * den);
  const x3 = modP(lambda * lambda - 2n * pt.x);
  const y3 = modP(lambda * (pt.x - x3) - pt.y);
  return { x: x3, y: y3 };
}

function p256Add(p1: AffinePoint, p2: AffinePoint): AffinePoint {
  if (!p1) return p2;
  if (!p2) return p1;
  if (p1.x === p2.x) {
    if (p1.y === p2.y) return p256Double(p1);
    return null;
  }
  const lambda = modP((p2.y - p1.y) * invModP(modP(p2.x - p1.x)));
  const x3 = modP(lambda * lambda - p1.x - p2.x);
  const y3 = modP(lambda * (p1.x - x3) - p1.y);
  return { x: x3, y: y3 };
}

function p256ScalarMultBase(scalar: bigint): { x: bigint; y: bigint } {
  let result: AffinePoint = null;
  let addend: AffinePoint = { x: P256_GX, y: P256_GY };
  let k = scalar;
  while (k > 0n) {
    if (k & 1n) result = p256Add(result, addend);
    addend = p256Double(addend);
    k >>= 1n;
  }
  if (!result) {
    throw new Error("Invalid P-256 scalar");
  }
  return result;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let out = 0n;
  for (let i = 0; i < bytes.length; i++) {
    out = (out << 8n) | BigInt(bytes[i]);
  }
  return out;
}

function bigIntToFixed32Bytes(v: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let cur = v;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

function bytesToB64Url(bytes: Uint8Array): string {
  return bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

// ============================================================================
// Server-side Hybrid Identity: ML-KEM-1024 + non-extractable ECDH P-256
//
// In serverless / multi-route deployments (Vercel, Cloudflare Workers, etc.),
// `/api/companion-stream`, `/api/voice-transcribe`, and `/api/handwriting-ocr`
// run in separate isolates. When a server secret is present in the runtime env,
// all routes deterministically derive the SAME 6-hour rotating ML-KEM-1024 +
// ECDH P-256 keypair (with seamless rollover accepting both current and previous
// epochs), eliminating cross-instance 409 key-mismatch failures while keeping
// private keys strictly in RAM and non-extractable.
// ============================================================================
interface ServerHybridIdentity {
  kid: string;
  pubB64: string;
  pqPubB64: string;
  ecdhPrivateKey: CryptoKey;
  pqSecretKey: Uint8Array;
}

type RuntimeEnvRequest = Request & {
  runtime?: {
    cloudflare?: {
      env?: Record<string, unknown>;
    };
  };
};

const SERVER_KEY_EPOCH_MS = 6 * 60 * 60 * 1000; // Rotate deterministic transport keypair every 6 hours
const MAX_CACHED_EPOCH_IDENTITIES = 8;

const deterministicIdentityCache = new Map<string, Promise<ServerHybridIdentity>>();
let ephemeralIdentityPromise: Promise<ServerHybridIdentity> | null = null;

function readTransportEnv(key: string, request?: Request): string {
  const reqEnv = (request as RuntimeEnvRequest | undefined)?.runtime?.cloudflare?.env;
  if (reqEnv && typeof reqEnv[key] === "string" && reqEnv[key]) {
    return cleanSupabaseEnvValue(reqEnv[key] as string);
  }
  const globalEnv = (globalThis as { __env__?: Record<string, unknown> }).__env__;
  if (globalEnv && typeof globalEnv[key] === "string" && globalEnv[key]) {
    return cleanSupabaseEnvValue(globalEnv[key] as string);
  }
  if (typeof process !== "undefined" && process.env) {
    const val = process.env[key];
    if (typeof val === "string" && val.trim()) {
      return cleanSupabaseEnvValue(val);
    }
  }
  return "";
}

function resolveServerTransportSecret(request?: Request): string {
  const fromDynamic =
    readTransportEnv("PROXY_SIGNING_SECRET", request) ||
    readTransportEnv("SUPABASE_SECRET_KEY", request) ||
    readTransportEnv("SUPABASE_SERVICE_ROLE_KEY", request) ||
    readTransportEnv("GROQ_API_KEY", request) ||
    readTransportEnv("B2_APPLICATION_KEY", request);
  if (fromDynamic) return fromDynamic;

  // Static `process.env.*` accesses allow Vite `define` (`serverDefines`) to
  // substitute build-time secrets on serverless runtimes where dynamic `process.env[k]` is empty.
  if (typeof process !== "undefined") {
    const fromStatic =
      process.env.PROXY_SIGNING_SECRET ||
      process.env.SUPABASE_SECRET_KEY ||
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.GROQ_API_KEY ||
      process.env.B2_APPLICATION_KEY ||
      "";
    if (fromStatic) return cleanSupabaseEnvValue(fromStatic);
  }
  return "";
}

async function deriveDeterministicServerIdentity(
  secret: string,
  epoch: number,
): Promise<ServerHybridIdentity> {
  // 1. Deterministic ML-KEM-1024 keypair from domain-separated SHA3-512 (64-byte seed)
  const pqSeed = sha3_512(enc.encode(`papervault-pq-transport:mlkem1024:v3:${epoch}:${secret}`));
  let pqKp: { publicKey: Uint8Array; secretKey: Uint8Array };
  try {
    pqKp = ml_kem1024.keygen(pqSeed);
  } finally {
    pqSeed.fill(0);
  }

  // 2. Deterministic ECDH P-256 keypair from independent domain-separated SHA3-512
  const ecSeed = sha3_512(enc.encode(`papervault-pq-transport:ecdh-p256:v3:${epoch}:${secret}`));
  let dBytes: Uint8Array;
  let xBytes: Uint8Array;
  let yBytes: Uint8Array;
  try {
    const scalar = (bytesToBigInt(ecSeed) % (P256_N - 1n)) + 1n;
    const pubPt = p256ScalarMultBase(scalar);
    dBytes = bigIntToFixed32Bytes(scalar);
    xBytes = bigIntToFixed32Bytes(pubPt.x);
    yBytes = bigIntToFixed32Bytes(pubPt.y);
  } finally {
    ecSeed.fill(0);
  }

  let ecdhPrivateKey: CryptoKey;
  try {
    ecdhPrivateKey = await globalThis.crypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        d: bytesToB64Url(dBytes),
        x: bytesToB64Url(xBytes),
        y: bytesToB64Url(yBytes),
      },
      { name: "ECDH", namedCurve: "P-256" },
      false, // non-extractable private key
      ["deriveBits"],
    );
  } finally {
    dBytes.fill(0);
  }

  const rawEcdhPub = new Uint8Array(65);
  rawEcdhPub[0] = 0x04;
  rawEcdhPub.set(xBytes, 1);
  rawEcdhPub.set(yBytes, 33);

  const idHash = sha3_512(concatBytes(pqKp.publicKey, rawEcdhPub));
  const kid = bytesToHex(idHash.slice(0, 8));

  return {
    kid,
    pubB64: bytesToB64(rawEcdhPub),
    pqPubB64: bytesToB64(pqKp.publicKey),
    ecdhPrivateKey,
    pqSecretKey: pqKp.secretKey,
  };
}

async function getDeterministicIdentityForEpoch(
  secret: string,
  epoch: number,
): Promise<ServerHybridIdentity> {
  const secretTag = bytesToHex(sha3_512(enc.encode(secret)).slice(0, 8));
  const cacheKey = `${secretTag}:${epoch}`;
  const cached = deterministicIdentityCache.get(cacheKey);
  if (cached) return cached;

  if (deterministicIdentityCache.size >= MAX_CACHED_EPOCH_IDENTITIES) {
    const oldestKey = deterministicIdentityCache.keys().next().value;
    if (oldestKey) deterministicIdentityCache.delete(oldestKey);
  }

  const promise = deriveDeterministicServerIdentity(secret, epoch).catch((err) => {
    deterministicIdentityCache.delete(cacheKey);
    throw err;
  });
  deterministicIdentityCache.set(cacheKey, promise);
  return promise;
}

async function getEphemeralServerIdentity(): Promise<ServerHybridIdentity> {
  if (!ephemeralIdentityPromise) {
    ephemeralIdentityPromise = (async () => {
      const [ecdhKp, pqKp] = await Promise.all([
        globalThis.crypto.subtle.generateKey(
          { name: "ECDH", namedCurve: "P-256" },
          false, // non-extractable private key
          ["deriveBits"],
        ) as Promise<CryptoKeyPair>,
        Promise.resolve(ml_kem1024.keygen()),
      ]);
      const rawEcdhPub = new Uint8Array(
        await globalThis.crypto.subtle.exportKey("raw", ecdhKp.publicKey),
      );
      const idHash = sha3_512(concatBytes(pqKp.publicKey, rawEcdhPub));
      const kid = bytesToHex(idHash.slice(0, 8));
      return {
        kid,
        pubB64: bytesToB64(rawEcdhPub),
        pqPubB64: bytesToB64(pqKp.publicKey),
        ecdhPrivateKey: ecdhKp.privateKey,
        pqSecretKey: pqKp.secretKey,
      };
    })();
  }
  return ephemeralIdentityPromise;
}

async function getServerIdentity(request?: Request): Promise<ServerHybridIdentity> {
  const secret = resolveServerTransportSecret(request);
  if (secret) {
    const currentEpoch = Math.floor(Date.now() / SERVER_KEY_EPOCH_MS);
    return getDeterministicIdentityForEpoch(secret, currentEpoch);
  }
  return getEphemeralServerIdentity();
}

async function resolveServerIdentityForKid(
  kid: string,
  request?: Request,
): Promise<ServerHybridIdentity | null> {
  const secret = resolveServerTransportSecret(request);
  if (secret) {
    const currentEpoch = Math.floor(Date.now() / SERVER_KEY_EPOCH_MS);
    const current = await getDeterministicIdentityForEpoch(secret, currentEpoch);
    if (current.kid === kid) return current;
    // Allow seamless decryption across 6-hour rotation boundary
    if (currentEpoch > 0) {
      const previous = await getDeterministicIdentityForEpoch(secret, currentEpoch - 1);
      if (previous.kid === kid) return previous;
    }
    return null;
  }
  const eph = await getEphemeralServerIdentity();
  return eph.kid === kid ? eph : null;
}

/** @internal Exposed for unit-testing deterministic cross-instance key derivation. */
export async function deriveServerTransportIdentityForTest(
  secret: string,
  epoch: number,
): Promise<ServerTransportPublicKeyResponse> {
  const id = await deriveDeterministicServerIdentity(secret, epoch);
  return {
    v: 3,
    alg: PQ_TRANSPORT_ALGORITHM,
    kid: id.kid,
    pub: id.pubB64,
    pqPub: id.pqPubB64,
  };
}

export async function getServerTransportPublicKey(
  request?: Request,
): Promise<ServerTransportPublicKeyResponse> {
  const id = await getServerIdentity(request);
  return {
    v: 3,
    alg: PQ_TRANSPORT_ALGORITHM,
    kid: id.kid,
    pub: id.pubB64,
    pqPub: id.pqPubB64,
  };
}

// ============================================================================
// Client-side cached server hybrid public keys
// ============================================================================
export interface CachedServerPublicKey {
  kid: string;
  pubB64: string;
  ecdhPublicKey: CryptoKey;
  pqPublicKey: Uint8Array;
}

const clientCachedServerKeys = new Map<string, CachedServerPublicKey>();
const clientKeyFetchPromises = new Map<string, Promise<CachedServerPublicKey>>();

export function clearCachedServerKey(): void {
  for (const entry of clientCachedServerKeys.values()) {
    if (entry.pqPublicKey) {
      entry.pqPublicKey.fill(0);
    }
  }
  clientCachedServerKeys.clear();
  clientKeyFetchPromises.clear();
}

export async function importServerTransportPublicKey(
  data: Partial<ServerTransportPublicKeyResponse>,
): Promise<CachedServerPublicKey> {
  if (!data?.kid || !data?.pub || !data?.pqPub) {
    throw new Error("Invalid Post-Quantum Companion key exchange response");
  }
  const ecdhPubBytes = b64ToBytes(data.pub);
  const pqPublicKey = b64ToBytes(data.pqPub);
  if (pqPublicKey.byteLength !== ML_KEM_1024_PUB_BYTES) {
    throw new Error("Invalid ML-KEM-1024 server public key size");
  }
  const ecdhPublicKey = await globalThis.crypto.subtle.importKey(
    "raw",
    buf(ecdhPubBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  return {
    kid: data.kid,
    pubB64: data.pub,
    ecdhPublicKey,
    pqPublicKey,
  };
}

async function fetchServerPublicKey(
  forceRefresh = false,
  endpointUrl = "/api/companion-stream",
): Promise<CachedServerPublicKey> {
  const cacheKey = endpointUrl || "/api/companion-stream";
  const cached = clientCachedServerKeys.get(cacheKey);
  if (cached && !forceRefresh) {
    return cached;
  }
  const inFlight = clientKeyFetchPromises.get(cacheKey);
  if (inFlight && !forceRefresh) {
    return inFlight;
  }
  const fetchPromise = (async () => {
    let res = await fetch(cacheKey, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok && cacheKey !== "/api/companion-stream") {
      res = await fetch("/api/companion-stream", {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
    }
    if (!res.ok) {
      throw new Error("Could not establish post-quantum secure channel with server");
    }
    const data = (await res.json()) as Partial<ServerTransportPublicKeyResponse>;
    const entry = await importServerTransportPublicKey(data);
    clientCachedServerKeys.set(cacheKey, entry);
    return entry;
  })();

  clientKeyFetchPromises.set(cacheKey, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    clientKeyFetchPromises.delete(cacheKey);
  }
}

export function prewarmCompanionTransportKey(endpointUrl = "/api/companion-stream"): Promise<void> {
  if (typeof navigator !== "undefined" && !navigator.onLine) return Promise.resolve();
  return fetchServerPublicKey(false, endpointUrl).then(
    () => undefined,
    () => undefined,
  );
}

function computeTranscriptHashHex(pqCtBytes: Uint8Array, epkBytes: Uint8Array): string {
  const digest = sha3_512(concatBytes(pqCtBytes, epkBytes));
  return bytesToHex(digest);
}

async function derivePostQuantumHybridAesGcmKey(
  pqSharedSecret: Uint8Array,
  ecdhSharedBits: ArrayBuffer,
  accessToken: string,
  saltB64: string,
  kid: string,
  transcriptHashHex: string,
  ts: number,
): Promise<CryptoKey> {
  const tokenHash = sha3_512(enc.encode(accessToken.trim()));
  const ecdhBytes = new Uint8Array(ecdhSharedBits);
  const ikm = concatBytes(pqSharedSecret, ecdhBytes, tokenHash);

  let keyMaterial: CryptoKey;
  try {
    keyMaterial = await globalThis.crypto.subtle.importKey("raw", buf(ikm), "HKDF", false, [
      "deriveKey",
    ]);
  } finally {
    ikm.fill(0);
    ecdhBytes.fill(0);
    tokenHash.fill(0);
  }

  const saltBytes = b64ToBytes(saltB64);
  const infoBytes = enc.encode(`papervault-pq-hybrid-v3:${kid}:${transcriptHashHex}:${ts}`);

  return globalThis.crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-512",
      salt: buf(saltBytes),
      info: buf(infoBytes),
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptCompanionRequestWithServerKey(
  serverKey: CachedServerPublicKey,
  accessToken: string,
  payload: unknown,
): Promise<{ envelope: EncryptedCompanionEnvelope; transportKey: CryptoKey }> {
  // 1. Post-Quantum ML-KEM-1024 encapsulation (NIST Level 5)
  const { cipherText: pqCtBytes, sharedSecret: pqSharedSecret } = ml_kem1024.encapsulate(
    serverKey.pqPublicKey,
  );

  // 2. Ephemeral ECDH P-256 keypair generated per request for hybrid forward secrecy
  const ephemeralKp = (await globalThis.crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  )) as CryptoKeyPair;

  const epkBytes = new Uint8Array(
    await globalThis.crypto.subtle.exportKey("raw", ephemeralKp.publicKey),
  );
  const epk = bytesToB64(epkBytes);
  const pqCt = bytesToB64(pqCtBytes);

  const ecdhSharedBits = await globalThis.crypto.subtle.deriveBits(
    { name: "ECDH", public: serverKey.ecdhPublicKey },
    ephemeralKp.privateKey,
    256,
  );

  const ts = Date.now();
  const salt = bytesToB64(randomBytes(32));
  const ivBytes = randomBytes(12);
  const iv = bytesToB64(ivBytes);
  const transcriptHashHex = computeTranscriptHashHex(pqCtBytes, epkBytes);

  let transportKey: CryptoKey;
  try {
    transportKey = await derivePostQuantumHybridAesGcmKey(
      pqSharedSecret,
      ecdhSharedBits,
      accessToken,
      salt,
      serverKey.kid,
      transcriptHashHex,
      ts,
    );
  } finally {
    pqSharedSecret.fill(0);
  }

  const aad = enc.encode(`req:v3:${serverKey.kid}:${transcriptHashHex}:${ts}:${salt}`);
  const plainBytes = enc.encode(JSON.stringify(payload));

  const ctBuf = await globalThis.crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: buf(ivBytes),
      additionalData: buf(aad),
      tagLength: 128,
    },
    transportKey,
    buf(plainBytes),
  );

  return {
    envelope: {
      v: 3,
      kid: serverKey.kid,
      epk,
      pqCt,
      ts,
      salt,
      iv,
      ct: bytesToB64(ctBuf),
    },
    transportKey,
  };
}

export async function encryptCompanionRequest(
  accessToken: string,
  payload: unknown,
  forceRefreshServerKey = false,
  endpointUrl = "/api/companion-stream",
): Promise<{ envelope: EncryptedCompanionEnvelope; transportKey: CryptoKey }> {
  const serverKey = await fetchServerPublicKey(forceRefreshServerKey, endpointUrl);
  return encryptCompanionRequestWithServerKey(serverKey, accessToken, payload);
}

export async function postEncryptedCompanionRequest(
  url: string,
  accessToken: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<{
  response: Response;
  transportKey: CryptoKey;
  envelope: EncryptedCompanionEnvelope;
}> {
  let attempt = await encryptCompanionRequest(accessToken, payload, false, url);
  let response = await boundApiFetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(attempt.envelope),
    signal,
  });

  // If the server rotated its ephemeral PQ+ECDH keypair, refresh once from the target endpoint and retry transparently
  if (response.status === 409 && response.headers.get("x-companion-key-mismatch") === "1") {
    attempt = await encryptCompanionRequest(accessToken, payload, true, url);
    response = await boundApiFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(attempt.envelope),
      signal,
    });
  }

  return {
    response,
    transportKey: attempt.transportKey,
    envelope: attempt.envelope,
  };
}

export class CompanionKeyMismatchError extends Error {
  constructor() {
    super("Server post-quantum transport key rotated");
    this.name = "CompanionKeyMismatchError";
  }
}

export async function decryptCompanionRequest(
  accessToken: string,
  envelope: EncryptedCompanionEnvelope,
  request?: Request,
): Promise<{ payload: unknown; transportKey: CryptoKey; ts: number }> {
  if (envelope.v !== 3) {
    throw new Error("Post-quantum transport protocol v3 is required");
  }
  const now = Date.now();
  if (
    typeof envelope.ts !== "number" ||
    !Number.isFinite(envelope.ts) ||
    Math.abs(now - envelope.ts) > MAX_CLOCK_SKEW_MS
  ) {
    throw new Error("Companion request timestamp expired or invalid");
  }

  const serverIdentity = await resolveServerIdentityForKid(envelope.kid, request);
  if (!serverIdentity) {
    throw new CompanionKeyMismatchError();
  }

  const pqCtBytes = b64ToBytes(envelope.pqCt);
  if (pqCtBytes.byteLength !== ML_KEM_1024_CT_BYTES) {
    throw new Error("Invalid ML-KEM-1024 transport ciphertext length");
  }

  // 1. Decapsulate ML-KEM-1024 shared secret
  const pqSharedSecret = ml_kem1024.decapsulate(pqCtBytes, serverIdentity.pqSecretKey);

  // 2. Compute ephemeral ECDH P-256 shared secret
  const epkBytes = b64ToBytes(envelope.epk);
  const clientPublicKey = await globalThis.crypto.subtle.importKey(
    "raw",
    buf(epkBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const ecdhSharedBits = await globalThis.crypto.subtle.deriveBits(
    { name: "ECDH", public: clientPublicKey },
    serverIdentity.ecdhPrivateKey,
    256,
  );

  const transcriptHashHex = computeTranscriptHashHex(pqCtBytes, epkBytes);

  let transportKey: CryptoKey;
  try {
    transportKey = await derivePostQuantumHybridAesGcmKey(
      pqSharedSecret,
      ecdhSharedBits,
      accessToken,
      envelope.salt,
      envelope.kid,
      transcriptHashHex,
      envelope.ts,
    );
  } finally {
    pqSharedSecret.fill(0);
  }

  const ivBytes = b64ToBytes(envelope.iv);
  const ctBytes = b64ToBytes(envelope.ct);
  const aad = enc.encode(
    `req:v3:${envelope.kid}:${transcriptHashHex}:${envelope.ts}:${envelope.salt}`,
  );

  const plainBuf = await globalThis.crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: buf(ivBytes),
      additionalData: buf(aad),
      tagLength: 128,
    },
    transportKey,
    buf(ctBytes),
  );

  const jsonStr = dec.decode(plainBuf);
  return {
    payload: JSON.parse(jsonStr),
    transportKey,
    ts: envelope.ts,
  };
}

export async function encryptStreamChunk(
  transportKey: CryptoKey,
  ts: number,
  seq: number,
  textChunk: string,
): Promise<string> {
  const ivBytes = randomBytes(12);
  const aad = enc.encode(`res:v3:${ts}:${seq}`);
  const ctBuf = await globalThis.crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: buf(ivBytes),
      additionalData: buf(aad),
      tagLength: 128,
    },
    transportKey,
    buf(enc.encode(textChunk)),
  );
  return `${seq}.${bytesToB64(ivBytes)}.${bytesToB64(ctBuf)}\n`;
}

export async function decryptStreamChunk(
  transportKey: CryptoKey,
  ts: number,
  expectedSeq: number,
  frameLine: string,
): Promise<string> {
  const parts = frameLine.trim().split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted stream frame");
  }
  const seq = Number(parts[0]);
  if (seq !== expectedSeq) {
    throw new Error("Stream frame sequence mismatch");
  }
  const ivBytes = b64ToBytes(parts[1]);
  const ctBytes = b64ToBytes(parts[2]);
  const aad = enc.encode(`res:v3:${ts}:${seq}`);

  const plainBuf = await globalThis.crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: buf(ivBytes),
      additionalData: buf(aad),
      tagLength: 128,
    },
    transportKey,
    buf(ctBytes),
  );

  return dec.decode(plainBuf);
}

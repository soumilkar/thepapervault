// Post-Quantum Hybrid End-to-End Authenticated Transport Envelope (Protocol v3)
// Suite: NIST FIPS 203 ML-KEM-1024 (Level 5) + Ephemeral ECDH P-256 + HKDF-SHA-512 + SHA3-512 + AES-256-GCM
//
// Protects AI Companion prompts, diary context, chat history, handwriting OCR images, and streamed replies
// against Harvest-Now-Decrypt-Later quantum adversaries, network interception, TLS-terminating middleboxes,
// header/token capture, tampering, and replay attacks.

import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { sha3_512 } from "@noble/hashes/sha3.js";
import { boundApiFetch } from "@/lib/session-binding";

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
// Server-side Hybrid Identity: ML-KEM-1024 + non-extractable ECDH P-256
// Private keys live strictly in RAM and never leave the process.
// ============================================================================
interface ServerHybridIdentity {
  kid: string;
  pubB64: string;
  pqPubB64: string;
  ecdhPrivateKey: CryptoKey;
  pqSecretKey: Uint8Array;
}

let serverIdentityPromise: Promise<ServerHybridIdentity> | null = null;

async function getServerIdentity(): Promise<ServerHybridIdentity> {
  if (!serverIdentityPromise) {
    serverIdentityPromise = (async () => {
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
  return serverIdentityPromise;
}

export async function getServerTransportPublicKey(): Promise<ServerTransportPublicKeyResponse> {
  const id = await getServerIdentity();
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

let clientCachedServerKey: CachedServerPublicKey | null = null;
let clientKeyFetchPromise: Promise<CachedServerPublicKey> | null = null;

export function clearCachedServerKey(): void {
  if (clientCachedServerKey?.pqPublicKey) {
    clientCachedServerKey.pqPublicKey.fill(0);
  }
  clientCachedServerKey = null;
  clientKeyFetchPromise = null;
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

async function fetchServerPublicKey(forceRefresh = false): Promise<CachedServerPublicKey> {
  if (clientCachedServerKey && !forceRefresh) {
    return clientCachedServerKey;
  }
  if (clientKeyFetchPromise && !forceRefresh) {
    return clientKeyFetchPromise;
  }
  clientKeyFetchPromise = (async () => {
    const res = await fetch("/api/companion-stream", {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) {
      throw new Error("Could not establish post-quantum secure channel with Companion");
    }
    const data = (await res.json()) as Partial<ServerTransportPublicKeyResponse>;
    const entry = await importServerTransportPublicKey(data);
    clientCachedServerKey = entry;
    return entry;
  })();

  try {
    return await clientKeyFetchPromise;
  } finally {
    clientKeyFetchPromise = null;
  }
}

export function prewarmCompanionTransportKey(): void {
  if (typeof navigator !== "undefined" && !navigator.onLine) return;
  void fetchServerPublicKey(false).catch(() => {});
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
): Promise<{ envelope: EncryptedCompanionEnvelope; transportKey: CryptoKey }> {
  const serverKey = await fetchServerPublicKey(forceRefreshServerKey);
  return encryptCompanionRequestWithServerKey(serverKey, accessToken, payload);
}

export async function postEncryptedCompanionRequest(
  url: string,
  accessToken: string,
  payload: unknown,
): Promise<{
  response: Response;
  transportKey: CryptoKey;
  envelope: EncryptedCompanionEnvelope;
}> {
  let attempt = await encryptCompanionRequest(accessToken, payload, false);
  let response = await boundApiFetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(attempt.envelope),
  });

  // If the server rotated its ephemeral PQ+ECDH keypair, refresh once and retry transparently
  if (response.status === 409 && response.headers.get("x-companion-key-mismatch") === "1") {
    attempt = await encryptCompanionRequest(accessToken, payload, true);
    response = await boundApiFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(attempt.envelope),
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

  const serverIdentity = await getServerIdentity();
  if (envelope.kid !== serverIdentity.kid) {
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

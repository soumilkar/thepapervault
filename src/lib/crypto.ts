// Browser-side Post-Quantum End-to-End Encryption (PQC-E2EE) helpers.
//
// Cryptographic suite (PQ-V2, NIST Security Level 5):
// - Key Encapsulation: NIST FIPS 203 ML-KEM-1024 (1568-byte pk / 1568-byte ct / 3168-byte sk)
// - Key Derivation: PBKDF2-HMAC-SHA512 (310,000 rounds, 256-bit salt) + NIST FIPS 202 SHAKE256 / SHA3-512
// - Authenticated Cipher: Per-item AES-256-GCM (128-bit auth tag, AAD-bound 96-bit random IV)
//   keyed from SHAKE256(domain || ML-KEM-1024 sharedSecret || vaultPqMasterSecret || iv)
//
// Includes automatic lossless text compression (Deflate-Raw) and smart WebP photo optimization
// right before encryption, plus 100% backward compatibility with legacy AES-256-GCM (v1) vaults
// and ciphertexts so existing accounts unlock and decrypt seamlessly.

import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { sha3_512, shake256 } from "@noble/hashes/sha3.js";
import { clearDiaryVectorCache } from "@/lib/diary-vectors";

export const LEGACY_KDF_ITERATIONS = 250_000;
export const PQ_KDF_ITERATIONS = 310_000;
const LEGACY_PQ_SUBSEED_ITERATIONS = 100_000;
const KEY_BITS = 256;

export const PQ_SALT_PREFIX = "pq2_";
export const PQ_TEXT_PREFIX = "pq2:";
export const PQ_FIELD_PREFIX = "e2ee:pq2:";
export const LEGACY_FIELD_PREFIX = "e2ee:v1:";

// 4-byte self-describing binary header ("PVQ2") followed by 1568-byte ML-KEM-1024 ciphertext + AES-256-GCM payload
const PQ_BIN_MAGIC = new Uint8Array([0x50, 0x56, 0x51, 0x32]); // "PVQ2"
export const ML_KEM_1024_CIPHERTEXT_BYTES = 1568;
const AES_GCM_TAG_BYTES = 16;

const enc = new TextEncoder();
const dec = new TextDecoder();

// Magic 2-byte prefix ([0x00, 0x5A] = "\0Z") marking Deflate-Raw compressed plaintext inside AES-GCM.
// Standard UTF-8 text/JSON never starts with a NUL byte (0x00), guaranteeing 100% backward compatibility.
const COMPRESSED_MAGIC_0 = 0x00;
const COMPRESSED_MAGIC_1 = 0x5a;
const MIN_COMPRESS_BYTES = 120;

// Cast helper: TS's lib.dom narrows BufferSource to ArrayBuffer-backed views, but Uint8Array
// from TextEncoder etc. is `Uint8Array<ArrayBufferLike>`. Crypto APIs accept both at runtime.
const buf = (v: Uint8Array): BufferSource => v as unknown as BufferSource;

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

export function toB64(bytes: ArrayBuffer | Uint8Array): string {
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

export function fromB64(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const b = Buffer.from(b64, "base64");
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/**
 * Generates a 256-bit (32-byte) salt tagged with the `pq2_` prefix (48 URL/base64-safe characters).
 * Automatically opts vault derivation & security-question verifiers into PBKDF2-HMAC-SHA512 (310k rounds)
 * + SHAKE256 + ML-KEM-1024 while remaining 100% compatible with existing storage schemas.
 */
export function generatePqSalt(): string {
  return `${PQ_SALT_PREFIX}${toB64(randomBytes(32))}`;
}

export function isPqSalt(salt: string | null | undefined): boolean {
  return typeof salt === "string" && salt.startsWith(PQ_SALT_PREFIX);
}

// ============================================================================
// In-memory Post-Quantum Vault Key Material (bound per unlocked CryptoKey)
// Never exported, never written to storage, explicitly zeroized on lock/rekey.
// ============================================================================
type VaultPqKeyMaterial = {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  pqMasterSecret: Uint8Array;
  kdfScheme: "pq-v2" | "legacy-upgraded";
};

const pqKeyRegistry = new WeakMap<CryptoKey, VaultPqKeyMaterial>();
const activePqMaterials = new Set<{ key: CryptoKey; material: VaultPqKeyMaterial }>();

function registerPqKeyMaterial(key: CryptoKey, material: VaultPqKeyMaterial): void {
  pqKeyRegistry.set(key, material);
  activePqMaterials.add({ key, material });
}

function zeroizeMaterial(material: VaultPqKeyMaterial): void {
  try {
    material.secretKey.fill(0);
    material.pqMasterSecret.fill(0);
    material.publicKey.fill(0);
  } catch {
    // ignore
  }
}

export function zeroizeVaultKey(key: CryptoKey | null | undefined): void {
  if (!key) return;
  const mat = pqKeyRegistry.get(key);
  if (mat) {
    zeroizeMaterial(mat);
    pqKeyRegistry.delete(key);
  }
  for (const entry of activePqMaterials) {
    if (entry.key === key) {
      zeroizeMaterial(entry.material);
      activePqMaterials.delete(entry);
    }
  }
}

export function getVaultCryptoSuite(key: CryptoKey | null): {
  postQuantum: boolean;
  kem: string;
  cipher: string;
  kdf: string;
} {
  const mat = key ? pqKeyRegistry.get(key) : undefined;
  return {
    postQuantum: Boolean(mat),
    kem: "NIST FIPS 203 ML-KEM-1024 (Level 5)",
    cipher: "AES-256-GCM + SHAKE256",
    kdf:
      mat?.kdfScheme === "legacy-upgraded"
        ? "PBKDF2-HMAC-SHA256 + SHA-512 PQ-Hybrid"
        : "PBKDF2-HMAC-SHA512 (310k) + SHAKE256",
  };
}

async function importPassphrase(passphrase: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", buf(enc.encode(passphrase)), "PBKDF2", false, [
    "deriveBits",
    "deriveKey",
  ]);
}

function buildPqMaterialFromSeed(
  seedBytes: Uint8Array,
  kdfScheme: "pq-v2" | "legacy-upgraded",
): VaultPqKeyMaterial {
  const kemSeedInput = concatBytes(enc.encode("papervault-pq2-mlkem1024:"), seedBytes);
  const kemSeed = shake256(kemSeedInput, { dkLen: 64 });
  kemSeedInput.fill(0);

  const kp = ml_kem1024.keygen(kemSeed);
  kemSeed.fill(0);

  const masterInput = concatBytes(enc.encode("papervault-pq2-master:"), seedBytes);
  const pqMasterSecret = shake256(masterInput, { dkLen: 32 });
  masterInput.fill(0);

  return {
    publicKey: kp.publicKey,
    secretKey: kp.secretKey,
    pqMasterSecret,
    kdfScheme,
  };
}

export async function deriveDataKey(passphrase: string, saltB64: string): Promise<CryptoKey> {
  const baseKey = await importPassphrase(passphrase);

  if (isPqSalt(saltB64)) {
    const rawSalt = fromB64(saltB64.slice(PQ_SALT_PREFIX.length));
    const masterSeedBuf = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: buf(rawSalt),
        iterations: PQ_KDF_ITERATIONS,
        hash: "SHA-512",
      },
      baseKey,
      512,
    );
    const masterSeed = new Uint8Array(masterSeedBuf);
    try {
      const aesInput = concatBytes(enc.encode("papervault-pq2-aes:"), masterSeed);
      const aesKeyBytes = shake256(aesInput, { dkLen: 32 });
      aesInput.fill(0);

      let dataKey: CryptoKey;
      try {
        dataKey = await crypto.subtle.importKey(
          "raw",
          buf(aesKeyBytes),
          { name: "AES-GCM", length: KEY_BITS },
          false,
          ["encrypt", "decrypt"],
        );
      } finally {
        aesKeyBytes.fill(0);
      }

      const pqMaterial = buildPqMaterialFromSeed(masterSeed, "pq-v2");
      registerPqKeyMaterial(dataKey, pqMaterial);
      return dataKey;
    } finally {
      masterSeed.fill(0);
    }
  }

  // Legacy vault salt: preserve exact AES-256-GCM key derivation for 100% backward compatibility,
  // while deriving an independent domain-separated ML-KEM-1024 keypair in parallel so all new
  // and updated items are immediately protected with Post-Quantum encryption.
  const rawSalt = fromB64(saltB64);
  const pqDomainSalt = sha3_512(concatBytes(enc.encode("papervault-pq-compat-v2:"), rawSalt));

  const [dataKey, pqSeedBuf] = await Promise.all([
    crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: buf(rawSalt),
        iterations: LEGACY_KDF_ITERATIONS,
        hash: "SHA-256",
      },
      baseKey,
      { name: "AES-GCM", length: KEY_BITS },
      false,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: buf(pqDomainSalt),
        iterations: LEGACY_PQ_SUBSEED_ITERATIONS,
        hash: "SHA-512",
      },
      baseKey,
      512,
    ),
  ]);

  const pqSeed = new Uint8Array(pqSeedBuf);
  try {
    const pqMaterial = buildPqMaterialFromSeed(pqSeed, "legacy-upgraded");
    registerPqKeyMaterial(dataKey, pqMaterial);
  } finally {
    pqSeed.fill(0);
  }

  return dataKey;
}

export async function deriveVerifier(passphrase: string, saltB64: string): Promise<string> {
  const baseKey = await importPassphrase(passphrase);

  if (isPqSalt(saltB64)) {
    const rawSalt = fromB64(saltB64.slice(PQ_SALT_PREFIX.length));
    const bits = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: buf(rawSalt),
        iterations: PQ_KDF_ITERATIONS,
        hash: "SHA-512",
      },
      baseKey,
      512,
    );
    const derived = new Uint8Array(bits);
    try {
      const domainInput = concatBytes(enc.encode("papervault-pq2-verifier:"), derived);
      const digest = sha3_512(domainInput);
      domainInput.fill(0);
      return toB64(digest);
    } finally {
      derived.fill(0);
    }
  }

  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: buf(fromB64(saltB64)),
      iterations: LEGACY_KDF_ITERATIONS,
      hash: "SHA-256",
    },
    baseKey,
    256,
  );
  return toB64(bits);
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bytesA = enc.encode(a);
  const bytesB = enc.encode(b);
  const len = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < len; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

async function deriveItemAesKey(
  pqSharedSecret: Uint8Array,
  pqMasterSecret: Uint8Array,
  iv: Uint8Array,
  domain: "text" | "bin",
): Promise<CryptoKey> {
  const input = concatBytes(
    enc.encode(`papervault-pq2-${domain}-key:`),
    pqSharedSecret,
    pqMasterSecret,
    iv,
  );
  const itemKeyBytes = shake256(input, { dkLen: 32 });
  input.fill(0);
  try {
    return await crypto.subtle.importKey(
      "raw",
      buf(itemKeyBytes),
      { name: "AES-GCM", length: KEY_BITS },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    itemKeyBytes.fill(0);
  }
}

async function compressPlaintextBytes(rawBytes: Uint8Array): Promise<Uint8Array> {
  if (rawBytes.byteLength < MIN_COMPRESS_BYTES || typeof CompressionStream === "undefined") {
    return rawBytes;
  }
  try {
    const cs = new CompressionStream("deflate-raw");
    const writer = cs.writable.getWriter();
    void writer.write(buf(rawBytes));
    void writer.close();
    const compressedBuffer = await new Response(cs.readable).arrayBuffer();
    const compressedBytes = new Uint8Array(compressedBuffer);
    if (compressedBytes.byteLength + 2 < rawBytes.byteLength) {
      const tagged = new Uint8Array(compressedBytes.byteLength + 2);
      tagged[0] = COMPRESSED_MAGIC_0;
      tagged[1] = COMPRESSED_MAGIC_1;
      tagged.set(compressedBytes, 2);
      return tagged;
    }
  } catch {
    // Fallback to uncompressed bytes if CompressionStream fails
  }
  return rawBytes;
}

const MAX_DECOMPRESSED_BYTES = 10 * 1024 * 1024; // 10 MB cap against decompression bombs

async function decompressPlaintextBytes(ptBuffer: ArrayBuffer): Promise<string> {
  const ptBytes = new Uint8Array(ptBuffer);
  if (
    ptBytes.byteLength > 2 &&
    ptBytes[0] === COMPRESSED_MAGIC_0 &&
    ptBytes[1] === COMPRESSED_MAGIC_1 &&
    typeof DecompressionStream !== "undefined"
  ) {
    try {
      const ds = new DecompressionStream("deflate-raw");
      const writer = ds.writable.getWriter();
      void writer.write(buf(ptBytes.subarray(2)));
      void writer.close();

      const reader = ds.readable.getReader();
      const chunks: Uint8Array[] = [];
      let totalLength = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalLength += value.byteLength;
          if (totalLength > MAX_DECOMPRESSED_BYTES) {
            void reader.cancel();
            throw new Error("Decompressed payload exceeds safety limit");
          }
          chunks.push(value);
        }
      }
      const combined = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return dec.decode(combined);
    } catch {
      // Fallback to raw UTF-8 decode if decompression fails
    }
  }
  return dec.decode(ptBuffer);
}

export function isPqEncryptedText(ct: string | null | undefined): boolean {
  return typeof ct === "string" && ct.startsWith(PQ_TEXT_PREFIX);
}

export async function encryptText(
  key: CryptoKey,
  plaintext: string,
): Promise<{ ct: string; iv: string }> {
  const iv = randomBytes(12);
  const rawBytes = enc.encode(plaintext);
  const payloadBytes = await compressPlaintextBytes(rawBytes);

  const pqMat = pqKeyRegistry.get(key);
  if (pqMat) {
    const { cipherText: pqCt, sharedSecret: pqSs } = ml_kem1024.encapsulate(pqMat.publicKey);
    let itemKey: CryptoKey;
    try {
      itemKey = await deriveItemAesKey(pqSs, pqMat.pqMasterSecret, iv, "text");
    } finally {
      pqSs.fill(0);
    }
    const aad = concatBytes(enc.encode("pq2:text:"), iv);
    const aesCt = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: buf(iv), additionalData: buf(aad), tagLength: 128 },
      itemKey,
      buf(payloadBytes),
    );
    return {
      ct: `${PQ_TEXT_PREFIX}${toB64(pqCt)}:${toB64(aesCt)}`,
      iv: toB64(iv),
    };
  }

  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: buf(iv), tagLength: 128 },
    key,
    buf(payloadBytes),
  );
  return { ct: toB64(ct), iv: toB64(iv) };
}

const MAX_DECRYPT_CACHE_ENTRIES = 2000;
let decryptTextCache = new WeakMap<CryptoKey, Map<string, string>>();

export function clearCryptoCache(options?: { preserveKey?: CryptoKey | null }): void {
  decryptTextCache = new WeakMap<CryptoKey, Map<string, string>>();
  clearDiaryVectorCache();

  const preserveKey = options?.preserveKey ?? null;
  for (const entry of activePqMaterials) {
    if (preserveKey && entry.key === preserveKey) continue;
    zeroizeMaterial(entry.material);
    pqKeyRegistry.delete(entry.key);
    activePqMaterials.delete(entry);
  }
}

export function peekCachedDecryptedText(
  key: CryptoKey | null | undefined,
  ctB64: string | null | undefined,
  ivB64: string | null | undefined,
): string | undefined {
  if (!key || !ctB64 || !ivB64) return undefined;
  const keyMap = decryptTextCache.get(key);
  if (!keyMap) return undefined;
  return keyMap.get(`${ivB64}:${ctB64}`);
}

export async function decryptText(key: CryptoKey, ctB64: string, ivB64: string): Promise<string> {
  let keyMap = decryptTextCache.get(key);
  const cacheKey = `${ivB64}:${ctB64}`;
  if (keyMap) {
    const cached = keyMap.get(cacheKey);
    if (cached !== undefined) return cached;
  }

  let pt: ArrayBuffer;
  if (ctB64.startsWith(PQ_TEXT_PREFIX)) {
    const pqMat = pqKeyRegistry.get(key);
    if (!pqMat) {
      throw new Error("Post-quantum vault key material is unavailable");
    }
    const rest = ctB64.slice(PQ_TEXT_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep <= 0) {
      throw new Error("Malformed post-quantum ciphertext envelope");
    }
    const pqCt = fromB64(rest.slice(0, sep));
    const aesCt = fromB64(rest.slice(sep + 1));
    if (pqCt.byteLength !== ML_KEM_1024_CIPHERTEXT_BYTES) {
      throw new Error("Invalid ML-KEM-1024 ciphertext length");
    }
    const ivBytes = fromB64(ivB64);
    const pqSs = ml_kem1024.decapsulate(pqCt, pqMat.secretKey);
    let itemKey: CryptoKey;
    try {
      itemKey = await deriveItemAesKey(pqSs, pqMat.pqMasterSecret, ivBytes, "text");
    } finally {
      pqSs.fill(0);
    }
    const aad = concatBytes(enc.encode("pq2:text:"), ivBytes);
    pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: buf(ivBytes), additionalData: buf(aad), tagLength: 128 },
      itemKey,
      buf(aesCt),
    );
  } else {
    pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: buf(fromB64(ivB64)), tagLength: 128 },
      key,
      buf(fromB64(ctB64)),
    );
  }

  const plain = await decompressPlaintextBytes(pt);

  if (!keyMap) {
    keyMap = new Map<string, string>();
    decryptTextCache.set(key, keyMap);
  } else if (keyMap.size >= MAX_DECRYPT_CACHE_ENTRIES) {
    const oldestKey = keyMap.keys().next().value;
    if (oldestKey !== undefined) keyMap.delete(oldestKey);
  }
  keyMap.set(cacheKey, plain);
  return plain;
}

export function isEncryptedField(value: string | null | undefined): boolean {
  return (
    typeof value === "string" &&
    (value.startsWith(PQ_FIELD_PREFIX) || value.startsWith(LEGACY_FIELD_PREFIX))
  );
}

export function isPqEncryptedField(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(PQ_FIELD_PREFIX);
}

export async function encryptField(key: CryptoKey, plaintext: string): Promise<string> {
  const { ct, iv } = await encryptText(key, plaintext);
  return `${PQ_FIELD_PREFIX}${iv}:${ct}`;
}

export async function decryptField(
  key: CryptoKey,
  raw: string,
): Promise<{ plaintext: string; wasEncrypted: boolean }> {
  if (!isEncryptedField(raw)) {
    return { plaintext: raw, wasEncrypted: false };
  }
  const prefix = raw.startsWith(PQ_FIELD_PREFIX) ? PQ_FIELD_PREFIX : LEGACY_FIELD_PREFIX;
  const rest = raw.slice(prefix.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) {
    return { plaintext: "[encrypted]", wasEncrypted: true };
  }
  const iv = rest.slice(0, sep);
  const ct = rest.slice(sep + 1);
  const plaintext = await decryptText(key, ct, iv);
  return { plaintext, wasEncrypted: true };
}

const OPTIMIZABLE_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_IMAGE_DIMENSION = 1920;
const WEBP_QUALITY = 0.84;

/**
 * Automatically optimizes raster photos (JPEG/PNG/WebP) on-device into high-resolution
 * WebP before encryption, shrinking 5–12 MB camera files down to ~200–350 KB while keeping
 * animated GIFs and already-compact images untouched.
 */
export async function optimizeImageBeforeEncryption(blob: Blob): Promise<Blob> {
  if (
    typeof document === "undefined" ||
    !blob.type ||
    !OPTIMIZABLE_IMAGE_MIMES.has(blob.type.toLowerCase())
  ) {
    return blob;
  }

  try {
    let width = 0;
    let height = 0;
    let drawSource: CanvasImageSource | null = null;
    let closeBitmap: (() => void) | null = null;

    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(blob);
      width = bitmap.width;
      height = bitmap.height;
      drawSource = bitmap;
      closeBitmap = () => bitmap.close();
    } else {
      const imgUrl = URL.createObjectURL(blob);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = (e) => reject(e);
          el.src = imgUrl;
        });
        width = img.naturalWidth || img.width;
        height = img.naturalHeight || img.height;
        drawSource = img;
      } finally {
        URL.revokeObjectURL(imgUrl);
      }
    }

    if (!drawSource || width <= 0 || height <= 0) {
      closeBitmap?.();
      return blob;
    }

    const longestEdge = Math.max(width, height);
    // Skip re-encoding if already a small WebP within dimensions
    if (
      blob.type === "image/webp" &&
      longestEdge <= MAX_IMAGE_DIMENSION &&
      blob.size <= 350 * 1024
    ) {
      closeBitmap?.();
      return blob;
    }

    const scale = longestEdge > MAX_IMAGE_DIMENSION ? MAX_IMAGE_DIMENSION / longestEdge : 1;
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      closeBitmap?.();
      return blob;
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(drawSource, 0, 0, targetWidth, targetHeight);
    closeBitmap?.();

    const optimizedBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), "image/webp", WEBP_QUALITY);
    });

    if (optimizedBlob && optimizedBlob.size > 0 && optimizedBlob.size < blob.size) {
      return optimizedBlob;
    }
  } catch {
    // Fallback to original blob if canvas decoding is unavailable
  }

  return blob;
}

export function isPqEncryptedBytes(bytes: ArrayBuffer | Uint8Array): boolean {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return (
    view.byteLength >= PQ_BIN_MAGIC.byteLength + ML_KEM_1024_CIPHERTEXT_BYTES + AES_GCM_TAG_BYTES &&
    view[0] === PQ_BIN_MAGIC[0] &&
    view[1] === PQ_BIN_MAGIC[1] &&
    view[2] === PQ_BIN_MAGIC[2] &&
    view[3] === PQ_BIN_MAGIC[3]
  );
}

export async function encryptRawBytes(
  key: CryptoKey,
  plainBuffer: ArrayBuffer,
): Promise<{ blob: Blob; iv: string }> {
  const iv = randomBytes(12);
  const pqMat = pqKeyRegistry.get(key);
  if (pqMat) {
    const { cipherText: pqCt, sharedSecret: pqSs } = ml_kem1024.encapsulate(pqMat.publicKey);
    let itemKey: CryptoKey;
    try {
      itemKey = await deriveItemAesKey(pqSs, pqMat.pqMasterSecret, iv, "bin");
    } finally {
      pqSs.fill(0);
    }
    const aad = concatBytes(enc.encode("pq2:bin:"), iv);
    const aesCt = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: buf(iv), additionalData: buf(aad), tagLength: 128 },
        itemKey,
        plainBuffer,
      ),
    );
    const framed = concatBytes(PQ_BIN_MAGIC, pqCt, aesCt);
    return {
      blob: new Blob([buf(framed)], { type: "application/octet-stream" }),
      iv: toB64(iv),
    };
  }

  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: buf(iv), tagLength: 128 },
    key,
    plainBuffer,
  );
  return {
    blob: new Blob([ct], { type: "application/octet-stream" }),
    iv: toB64(iv),
  };
}

export async function encryptBlob(
  key: CryptoKey,
  blob: Blob,
): Promise<{ blob: Blob; iv: string; mime: string }> {
  const optimized = await optimizeImageBeforeEncryption(blob);
  const buffer = await optimized.arrayBuffer();
  const { blob: encBlob, iv } = await encryptRawBytes(key, buffer);
  return {
    blob: encBlob,
    iv,
    mime: optimized.type || blob.type || "application/octet-stream",
  };
}

export async function decryptBytes(
  key: CryptoKey,
  bytes: ArrayBuffer,
  ivB64: string,
): Promise<ArrayBuffer> {
  const ivBytes = fromB64(ivB64);
  const view = new Uint8Array(bytes);

  if (isPqEncryptedBytes(view)) {
    const pqMat = pqKeyRegistry.get(key);
    if (pqMat) {
      try {
        const pqCt = view.subarray(
          PQ_BIN_MAGIC.byteLength,
          PQ_BIN_MAGIC.byteLength + ML_KEM_1024_CIPHERTEXT_BYTES,
        );
        const aesCt = view.subarray(PQ_BIN_MAGIC.byteLength + ML_KEM_1024_CIPHERTEXT_BYTES);
        const pqSs = ml_kem1024.decapsulate(pqCt, pqMat.secretKey);
        let itemKey: CryptoKey;
        try {
          itemKey = await deriveItemAesKey(pqSs, pqMat.pqMasterSecret, ivBytes, "bin");
        } finally {
          pqSs.fill(0);
        }
        const aad = concatBytes(enc.encode("pq2:bin:"), ivBytes);
        return await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: buf(ivBytes), additionalData: buf(aad), tagLength: 128 },
          itemKey,
          buf(aesCt),
        );
      } catch (pqErr) {
        // Only fall back to legacy AES-GCM if the payload happened to collide with the 4-byte magic
        try {
          return await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: buf(ivBytes), tagLength: 128 },
            key,
            bytes,
          );
        } catch {
          throw pqErr;
        }
      }
    }
  }

  return crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(ivBytes), tagLength: 128 }, key, bytes);
}

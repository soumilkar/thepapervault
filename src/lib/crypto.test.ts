/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  LEGACY_FIELD_PREFIX,
  LEGACY_KDF_ITERATIONS,
  ML_KEM_1024_CIPHERTEXT_BYTES,
  PQ_FIELD_PREFIX,
  PQ_SALT_PREFIX,
  PQ_TEXT_PREFIX,
  clearCryptoCache,
  decryptBytes,
  decryptField,
  decryptText,
  deriveDataKey,
  deriveVerifier,
  encryptBlob,
  encryptField,
  encryptRawBytes,
  encryptText,
  fromB64,
  generatePqSalt,
  getVaultCryptoSuite,
  isEncryptedField,
  isPqEncryptedBytes,
  isPqEncryptedField,
  isPqEncryptedText,
  isPqSalt,
  randomBytes,
  timingSafeEqualStr,
  toB64,
  zeroizeVaultKey,
} from "@/lib/crypto";

const B64_TOKEN_RE = /^[A-Za-z0-9+/=_-]+$/;

describe("Post-Quantum Vault Cryptography (ML-KEM-1024 + SHAKE256 + AES-256-GCM)", () => {
  it("generates storage-proxy-compatible 256-bit pq2_ salts", () => {
    const s1 = generatePqSalt();
    const s2 = generatePqSalt();
    assert.notEqual(s1, s2);
    assert.equal(isPqSalt(s1), true);
    assert.equal(s1.startsWith(PQ_SALT_PREFIX), true);
    assert.equal(s1.length, 48); // "pq2_" (4) + base64(32 bytes) (44)
    assert.match(s1, B64_TOKEN_RE);
    assert.equal(fromB64(s1.slice(PQ_SALT_PREFIX.length)).byteLength, 32);

    const legacySalt = toB64(randomBytes(16));
    assert.equal(isPqSalt(legacySalt), false);
    assert.equal(isPqSalt(null), false);
  });

  it("derives deterministic pq-v2 verifiers (88-char SHA3-512) and legacy verifiers (44-char SHA-256)", async () => {
    const pass = "correct-horse-quantum-staple-2026!";
    const pqSalt = generatePqSalt();
    const v1 = await deriveVerifier(pass, pqSalt);
    const v2 = await deriveVerifier(pass, pqSalt);
    const vWrong = await deriveVerifier("wrong-passphrase", pqSalt);

    assert.equal(v1, v2);
    assert.equal(v1.length, 88); // base64 of 64-byte SHA3-512 digest
    assert.match(v1, B64_TOKEN_RE);
    assert.equal(timingSafeEqualStr(v1, v2), true);
    assert.equal(timingSafeEqualStr(v1, vWrong), false);

    const legacySalt = toB64(randomBytes(16));
    const lv1 = await deriveVerifier(pass, legacySalt);
    const lv2 = await deriveVerifier(pass, legacySalt);
    assert.equal(lv1, lv2);
    assert.equal(lv1.length, 44); // base64 of 32-byte SHA-256 bits
  });

  it("encrypts and decrypts short and compressible text with ML-KEM-1024 across separate sessions", async () => {
    const pass = "vault-passphrase-alpha-99";
    const salt = generatePqSalt();

    const keySessionA = await deriveDataKey(pass, salt);
    const keySessionB = await deriveDataKey(pass, salt);
    const wrongKey = await deriveDataKey("different-passphrase", salt);

    const suite = getVaultCryptoSuite(keySessionA);
    assert.equal(suite.postQuantum, true);
    assert.match(suite.kem, /ML-KEM-1024/);

    const shortPlain = "Private diary entry — morning coffee.";
    const longPlain = "Repeated diary reflections about quiet paper journals. ".repeat(40);

    const encShort = await encryptText(keySessionA, shortPlain);
    const encLong = await encryptText(keySessionA, longPlain);

    assert.equal(isPqEncryptedText(encShort.ct), true);
    assert.equal(encShort.ct.startsWith(PQ_TEXT_PREFIX), true);
    assert.equal(isPqEncryptedText(encLong.ct), true);

    // Verify embedded ML-KEM-1024 ciphertext is 1568 bytes
    const rest = encShort.ct.slice(PQ_TEXT_PREFIX.length);
    const sep = rest.indexOf(":");
    assert.ok(sep > 0);
    assert.equal(fromB64(rest.slice(0, sep)).byteLength, ML_KEM_1024_CIPHERTEXT_BYTES);

    // Cross-session decryption (deterministic ML-KEM-1024 keypair)
    assert.equal(await decryptText(keySessionB, encShort.ct, encShort.iv), shortPlain);
    assert.equal(await decryptText(keySessionB, encLong.ct, encLong.iv), longPlain);

    // Wrong key must reject
    await assert.rejects(() => decryptText(wrongKey, encShort.ct, encShort.iv));

    // Tampered ML-KEM ciphertext must reject
    const pqCtBytes = fromB64(rest.slice(0, sep));
    pqCtBytes[0] ^= 0xff;
    const tamperedPqCt = `${PQ_TEXT_PREFIX}${toB64(pqCtBytes)}:${rest.slice(sep + 1)}`;
    await assert.rejects(() => decryptText(keySessionB, tamperedPqCt, encShort.iv));

    // Tampered AES-GCM ciphertext must reject
    const aesCtBytes = fromB64(rest.slice(sep + 1));
    aesCtBytes[aesCtBytes.length - 1] ^= 0x01;
    const tamperedAesCt = `${PQ_TEXT_PREFIX}${rest.slice(0, sep)}:${toB64(aesCtBytes)}`;
    await assert.rejects(() => decryptText(keySessionB, tamperedAesCt, encShort.iv));

    // Tampered IV (AAD-bound) must reject
    const tamperedIv = fromB64(encShort.iv);
    tamperedIv[0] ^= 0x01;
    await assert.rejects(() => decryptText(keySessionB, encShort.ct, toB64(tamperedIv)));

    zeroizeVaultKey(keySessionA);
    zeroizeVaultKey(keySessionB);
    zeroizeVaultKey(wrongKey);
  });

  it("maintains 100% backward compatibility with legacy AES-256-GCM vaults and ciphertexts", async () => {
    const pass = "legacy-account-passphrase";
    const legacySaltBytes = randomBytes(16);
    const legacySaltB64 = toB64(legacySaltBytes);

    // Simulate pre-PQC v1 key derivation and raw AES-256-GCM encryption directly via WebCrypto
    const baseKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(pass),
      "PBKDF2",
      false,
      ["deriveKey"],
    );
    const rawLegacyKey = await crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: legacySaltBytes as unknown as BufferSource,
        iterations: LEGACY_KDF_ITERATIONS,
        hash: "SHA-256",
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );

    const ivText = randomBytes(12);
    const legacyTextPlain = "Written in 2025 before post-quantum upgrade";
    const legacyTextCtBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: ivText as unknown as BufferSource, tagLength: 128 },
      rawLegacyKey,
      new TextEncoder().encode(legacyTextPlain),
    );
    const legacyTextCtB64 = toB64(legacyTextCtBuf);
    const legacyTextIvB64 = toB64(ivText);
    const legacyFieldRaw = `${LEGACY_FIELD_PREFIX}${legacyTextIvB64}:${legacyTextCtB64}`;

    const ivBin = randomBytes(12);
    const legacyBinPlain = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const legacyBinCtBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: ivBin as unknown as BufferSource, tagLength: 128 },
      rawLegacyKey,
      legacyBinPlain,
    );

    // Unlock same legacy vault with upgraded deriveDataKey
    const unlockedA = await deriveDataKey(pass, legacySaltB64);
    const unlockedB = await deriveDataKey(pass, legacySaltB64);

    assert.equal(getVaultCryptoSuite(unlockedA).postQuantum, true);
    assert.match(getVaultCryptoSuite(unlockedA).kdf, /PQ-Hybrid/);

    // 1. Legacy ciphertexts decrypt cleanly
    assert.equal(await decryptText(unlockedA, legacyTextCtB64, legacyTextIvB64), legacyTextPlain);
    assert.equal(isEncryptedField(legacyFieldRaw), true);
    assert.equal(isPqEncryptedField(legacyFieldRaw), false);
    const decField = await decryptField(unlockedA, legacyFieldRaw);
    assert.deepEqual(decField, { plaintext: legacyTextPlain, wasEncrypted: true });

    const decLegacyBin = new Uint8Array(
      await decryptBytes(unlockedA, legacyBinCtBuf, toB64(ivBin)),
    );
    assert.deepEqual(decLegacyBin, legacyBinPlain);

    // 2. New writes on the legacy vault automatically use ML-KEM-1024 and decrypt cross-session
    const upgradedText = await encryptText(unlockedA, "New post-quantum entry on legacy vault");
    assert.equal(isPqEncryptedText(upgradedText.ct), true);
    assert.equal(
      await decryptText(unlockedB, upgradedText.ct, upgradedText.iv),
      "New post-quantum entry on legacy vault",
    );

    zeroizeVaultKey(unlockedA);
    zeroizeVaultKey(unlockedB);
  });

  it("encrypts and decrypts fields (e2ee:pq2:) and binary blobs (PVQ2 + ML-KEM-1024)", async () => {
    const salt = generatePqSalt();
    const key = await deriveDataKey("binary-and-field-pass", salt);

    const encFolder = await encryptField(key, "Travel Reflections");
    assert.equal(isEncryptedField(encFolder), true);
    assert.equal(isPqEncryptedField(encFolder), true);
    assert.equal(encFolder.startsWith(PQ_FIELD_PREFIX), true);
    assert.deepEqual(await decryptField(key, encFolder), {
      plaintext: "Travel Reflections",
      wasEncrypted: true,
    });
    assert.deepEqual(await decryptField(key, "Plaintext Legacy Folder"), {
      plaintext: "Plaintext Legacy Folder",
      wasEncrypted: false,
    });

    const samplePayload = randomBytes(4096);
    const { blob, iv } = await encryptRawBytes(key, samplePayload.buffer as ArrayBuffer);
    const encBuf = await blob.arrayBuffer();
    const encView = new Uint8Array(encBuf);

    assert.equal(isPqEncryptedBytes(encView), true);
    assert.equal(new TextDecoder().decode(encView.subarray(0, 4)), "PVQ2");
    assert.equal(
      encView.byteLength,
      4 + ML_KEM_1024_CIPHERTEXT_BYTES + samplePayload.byteLength + 16,
    );

    const decBuf = new Uint8Array(await decryptBytes(key, encBuf, iv));
    assert.deepEqual(decBuf, samplePayload);

    // Tampered binary payload must reject
    const tampered = encView.slice();
    tampered[tampered.byteLength - 1] ^= 0xff;
    await assert.rejects(() => decryptBytes(key, tampered.buffer as ArrayBuffer, iv));

    // encryptBlob wrapper round-trip (non-image mime skips canvas)
    const audioBlob = new Blob([samplePayload as unknown as BlobPart], { type: "audio/webm" });
    const encAudio = await encryptBlob(key, audioBlob);
    assert.equal(encAudio.mime, "audio/webm");
    const decAudio = new Uint8Array(
      await decryptBytes(key, await encAudio.blob.arrayBuffer(), encAudio.iv),
    );
    assert.deepEqual(decAudio, samplePayload);

    zeroizeVaultKey(key);
  });

  it("zeroizes old PQ key material while preserving an explicitly retained new key", async () => {
    const salt1 = generatePqSalt();
    const salt2 = generatePqSalt();
    const oldKey = await deriveDataKey("old-passphrase-1", salt1);
    const newKey = await deriveDataKey("new-passphrase-2", salt2);

    const oldEnc = await encryptText(oldKey, "Old secret");
    const newEnc = await encryptText(newKey, "New secret");

    clearCryptoCache({ preserveKey: newKey });

    assert.equal(getVaultCryptoSuite(oldKey).postQuantum, false);
    assert.equal(getVaultCryptoSuite(newKey).postQuantum, true);

    await assert.rejects(() => decryptText(oldKey, oldEnc.ct, oldEnc.iv));
    assert.equal(await decryptText(newKey, newEnc.ct, newEnc.iv), "New secret");

    clearCryptoCache();
    assert.equal(getVaultCryptoSuite(newKey).postQuantum, false);
  });
});

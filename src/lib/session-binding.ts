// Client-side Device-Bound Session Proof-of-Possession (DPoP-style)
//
// Generates a browser-profile-bound non-extractable ECDSA P-256 keypair stored in IndexedDB.
// Because the private CryptoKey is marked `extractable: false`, its raw key bytes cannot be
// read or exfiltrated from localStorage or JavaScript memory. Every authenticated API request
// attaches a short-lived signed `X-PV-DPoP` proof binding the request method, path, timestamp,
// unique nonce (`jti`), and SHA-256 hash of the active Bearer token (`ath`) to this device key.
// If an attacker steals the Bearer JWT and replays it from another browser or device, the server
// detects the missing/mismatched device key and immediately revokes the hijacked session.

const BINDING_DB_NAME = "papervault_device_binding_v1";
const BINDING_STORE_NAME = "keys";
const BINDING_KEY_ID = "dpop_ecdsa_p256_v1";

export const SESSION_HIJACK_EVENT = "papervault:session-hijack-detected";
export const SESSION_SIGN_OUT_BC_CHANNEL = "papervault:session_signout_sync_v1";

interface StoredDeviceBinding {
  id: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey;
  createdAt: number;
}

let cachedBinding: StoredDeviceBinding | null = null;
let bindingLoadPromise: Promise<StoredDeviceBinding | null> | null = null;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomJti(): string {
  const buf = new Uint8Array(16);
  globalThis.crypto.getRandomValues(buf);
  return bytesToBase64Url(buf);
}

async function sha256Base64Url(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return bytesToBase64Url(new Uint8Array(digest));
}

function openBindingDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(BINDING_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(BINDING_STORE_NAME)) {
          db.createObjectStore(BINDING_STORE_NAME, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readBindingFromIdb(): Promise<StoredDeviceBinding | null> {
  const db = await openBindingDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(BINDING_STORE_NAME, "readonly");
      const store = tx.objectStore(BINDING_STORE_NAME);
      const req = store.get(BINDING_KEY_ID);
      req.onsuccess = () => {
        const val = req.result as StoredDeviceBinding | undefined;
        db.close();
        if (val?.privateKey && val?.publicJwk?.x && val?.publicJwk?.y) {
          resolve(val);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

async function writeBindingToIdb(record: StoredDeviceBinding): Promise<void> {
  const db = await openBindingDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(BINDING_STORE_NAME, "readwrite");
      const store = tx.objectStore(BINDING_STORE_NAME);
      store.put(record);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

async function generateDeviceBinding(): Promise<StoredDeviceBinding> {
  const kp = (await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false, // Non-extractable: private key bytes can never be exported
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const rawJwk = await globalThis.crypto.subtle.exportKey("jwk", kp.publicKey);
  const publicJwk: JsonWebKey = {
    kty: rawJwk.kty,
    crv: rawJwk.crv,
    x: rawJwk.x,
    y: rawJwk.y,
  };

  return {
    id: BINDING_KEY_ID,
    privateKey: kp.privateKey,
    publicJwk,
    createdAt: Date.now(),
  };
}

export async function getOrCreateDeviceBinding(): Promise<StoredDeviceBinding | null> {
  if (typeof globalThis.crypto?.subtle === "undefined") return null;
  if (cachedBinding) return cachedBinding;
  if (bindingLoadPromise) return bindingLoadPromise;

  const loadOrInit = async (): Promise<StoredDeviceBinding | null> => {
    const existing = await readBindingFromIdb();
    if (existing) {
      cachedBinding = existing;
      return existing;
    }
    const created = await generateDeviceBinding();
    cachedBinding = created;
    await writeBindingToIdb(created).catch(() => {});
    return created;
  };

  bindingLoadPromise = (async () => {
    try {
      const locks =
        typeof navigator !== "undefined"
          ? (navigator as Navigator & { locks?: LockManager }).locks
          : undefined;
      if (locks && typeof locks.request === "function") {
        return await locks.request("papervault-dpop-keygen-v1", loadOrInit);
      }
      return await loadOrInit();
    } catch {
      return null;
    } finally {
      bindingLoadPromise = null;
    }
  })();

  return bindingLoadPromise;
}

export async function clearDeviceSessionBinding(): Promise<void> {
  cachedBinding = null;
  bindingLoadPromise = null;
  const db = await openBindingDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(BINDING_STORE_NAME, "readwrite");
      tx.objectStore(BINDING_STORE_NAME).delete(BINDING_KEY_ID);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

function normalizeProofPath(urlOrPath: string): string {
  try {
    const base =
      typeof window !== "undefined" ? window.location.origin : "https://papervault.local";
    const parsed = new URL(urlOrPath, base);
    return parsed.pathname || "/";
  } catch {
    const qIdx = urlOrPath.indexOf("?");
    return qIdx >= 0 ? urlOrPath.slice(0, qIdx) : urlOrPath;
  }
}

export async function createSessionProofHeader(
  method: string,
  urlOrPath: string,
  accessToken: string,
): Promise<string | null> {
  if (!accessToken?.trim()) return null;
  const binding = await getOrCreateDeviceBinding();
  if (!binding) return null;

  try {
    const ath = await sha256Base64Url(accessToken.trim());
    const payload = {
      v: 1,
      htm: (method || "GET").toUpperCase(),
      htu: normalizeProofPath(urlOrPath),
      iat: Math.floor(Date.now() / 1000),
      jti: randomJti(),
      ath,
      jwk: binding.publicJwk,
    };

    const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
    const payloadB64 = bytesToBase64Url(payloadBytes);
    const sigBuffer = await globalThis.crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      binding.privateKey,
      new TextEncoder().encode(payloadB64),
    );
    const sigB64 = bytesToBase64Url(new Uint8Array(sigBuffer));
    return `${payloadB64}.${sigB64}`;
  } catch {
    return null;
  }
}

export async function buildBoundAuthHeaders(
  accessToken: string,
  method: string,
  urlOrPath: string,
  extraHeaders?: Record<string, string>,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    ...(extraHeaders ?? {}),
    Authorization: `Bearer ${accessToken}`,
  };
  const proof = await createSessionProofHeader(method, urlOrPath, accessToken);
  if (proof) {
    headers["X-PV-DPoP"] = proof;
  }
  return headers;
}

export function checkResponseForSessionHijack(res: Response): void {
  if (typeof window === "undefined") return;
  if (res.status === 401 && res.headers.get("X-PV-Session-Error") === "SESSION_HIJACK_DETECTED") {
    window.dispatchEvent(new CustomEvent(SESSION_HIJACK_EVENT));
  }
}

export async function boundApiFetch(
  url: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const method = (init.method || "GET").toUpperCase();
  const headers = new Headers(init.headers);
  const auth = headers.get("Authorization") || headers.get("authorization") || "";
  if (auth.startsWith("Bearer ")) {
    const token = auth.slice("Bearer ".length).trim();
    if (token && !headers.has("X-PV-DPoP")) {
      const proof = await createSessionProofHeader(method, url, token);
      if (proof) {
        headers.set("X-PV-DPoP", proof);
      }
    }
  }
  const res = await fetchImpl(url, { ...init, headers });
  checkResponseForSessionHijack(res);
  return res;
}

export async function revokeServerSession(
  accessToken: string | null | undefined,
  scope: "current" | "all" = "current",
): Promise<void> {
  if (!accessToken?.trim()) return;
  try {
    const url = "/api/storage-proxy?action=session-revoke";
    const headers = await buildBoundAuthHeaders(accessToken, "POST", url, {
      "Content-Type": "application/json",
    });
    await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ scope }),
      keepalive: true,
    });
  } catch {
    // Best-effort revocation during sign-out
  }
}

export function broadcastSignOutToOtherTabs(userId?: string): void {
  if (typeof window === "undefined" || !("BroadcastChannel" in window)) return;
  try {
    const bc = new BroadcastChannel(SESSION_SIGN_OUT_BC_CHANNEL);
    bc.postMessage({ type: "sign_out", userId: userId || "" });
    bc.close();
  } catch {
    // ignore
  }
}

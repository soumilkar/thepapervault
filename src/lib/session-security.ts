// Server-side Session Security, Anti-Hijacking (DPoP Binding), Token Revocation & Cross-Site Guard
//
// Shared across `/api/storage-proxy`, `/api/companion-stream`, and `/api/handwriting-ocr`.
// Defends against:
//  1. Session hijacking via stolen Bearer JWTs (binds each JWT `sid` to a client's non-extractable
//     ECDSA P-256 public key thumbprint + coarse User-Agent family; detects replay or key mismatch
//     and immediately revokes the compromised session).
//  2. Stale/logged-out JWT reuse (strict JWT `exp` enforcement, short <=60s SHA-256-keyed cache,
//     and immediate server-side token/session/user revocation store).
//  3. Cross-site request forgery / cross-origin API abuse (`Sec-Fetch-Site` + `Origin` checks).

import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { cleanSupabaseEnvValue, createSupabaseOpaqueKeySafeFetch } from "@/lib/supabase-fetch";

const MAX_TOKEN_CACHE_ENTRIES = 600;
const MAX_TOKEN_CACHE_TTL_MS = 60 * 1000; // Max 60s (never exceeds JWT exp)
const DPOP_MAX_SKEW_SEC = 120; // 2-minute anti-replay window
const MAX_DPOP_JTIS = 4000;
const MAX_SESSION_BINDINGS = 2000;
const MAX_REVOCATION_ENTRIES = 2000;
const SESSION_BINDING_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const REVOCATION_TTL_MS = 24 * 60 * 60 * 1000;

export interface ParsedJwtClaims {
  sub?: string;
  email?: string;
  exp?: number;
  iat?: number;
  session_id?: string;
  sid?: string;
  amr?: Array<{ method?: string; timestamp?: number }>;
  [key: string]: unknown;
}

export interface VerifiedSessionContext {
  userId: string;
  email?: string;
  token: string;
  tokenHash: string;
  sessionKey: string;
  claims: ParsedJwtClaims;
}

export type AuthGuardResult =
  | { ok: true; session: VerifiedSessionContext }
  | {
      ok: false;
      status: 401 | 403;
      error: string;
      code:
        | "UNAUTHORIZED"
        | "TOKEN_EXPIRED"
        | "SESSION_REVOKED"
        | "SESSION_HIJACK_DETECTED"
        | "CROSS_SITE_BLOCKED";
    };

interface CachedVerifiedToken {
  userId: string;
  email?: string;
  claims: ParsedJwtClaims;
  expiresAt: number;
}

interface SessionBindingRecord {
  userId: string;
  jkt: string | null; // RFC 7638 JWK thumbprint of bound non-extractable ECDSA key
  uaFamily: string;
  boundAt: number;
  lastSeenAt: number;
}

const verifiedTokenCache = new Map<string, CachedVerifiedToken>();
const sessionBindings = new Map<string, SessionBindingRecord>();
const usedDpopJtis = new Map<string, number>();
const revokedTokenHashes = new Map<string, number>();
const revokedSessionKeys = new Map<string, number>();
const userRevokedBeforeSec = new Map<string, number>();

function bytesToBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64u: string): Uint8Array {
  const padded =
    b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64u.length % 4)) % 4);
  if (typeof Buffer !== "undefined") {
    const b = Buffer.from(padded, "base64");
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function sha256Base64Url(input: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return bytesToBase64Url(new Uint8Array(digest));
}

export function parseJwtClaims(token: string): ParsedJwtClaims | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const raw = new TextDecoder().decode(base64UrlToBytes(parts[1]));
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as ParsedJwtClaims;
  } catch {
    return null;
  }
}

export function getSessionKeyFromClaims(userId: string, claims: ParsedJwtClaims | null): string {
  const sid =
    (typeof claims?.session_id === "string" && claims.session_id.trim()) ||
    (typeof claims?.sid === "string" && claims.sid.trim()) ||
    "";
  if (sid) return `sid:${sid}`;
  const iat = typeof claims?.iat === "number" ? claims.iat : 0;
  return `usr:${userId}:${iat}`;
}

export function extractUserAgentFamily(uaHeader: string | null | undefined): string {
  const ua = (uaHeader || "").toLowerCase();
  if (!ua) return "none";

  let engine = "other";
  if (ua.includes("firefox/") || ua.includes("fxios/")) engine = "firefox";
  else if (ua.includes("edg/") || ua.includes("edga/") || ua.includes("edgios/")) engine = "edge";
  else if (ua.includes("chrome/") || ua.includes("crios/") || ua.includes("chromium/"))
    engine = "chromium";
  else if (ua.includes("safari/")) engine = "safari";
  else if (
    ua.includes("curl/") ||
    ua.includes("python") ||
    ua.includes("node") ||
    ua.includes("undici") ||
    ua.includes("postman")
  ) {
    engine = "cli";
  }

  let os = "other";
  if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("ipod")) os = "ios";
  else if (ua.includes("android")) os = "android";
  else if (ua.includes("mac os") || ua.includes("macintosh")) os = "mac";
  else if (ua.includes("windows")) os = "win";
  else if (ua.includes("linux") || ua.includes("cros")) os = "linux";

  return `${engine}:${os}`;
}

function pruneMapByExpiry<K>(map: Map<K, number>, maxSize: number, now: number) {
  if (map.size < maxSize) return;
  for (const [k, exp] of map) {
    if (exp <= now || map.size >= maxSize) {
      map.delete(k);
    }
  }
}

export function revokeTokenHash(tokenHash: string, now = Date.now()): void {
  pruneMapByExpiry(revokedTokenHashes, MAX_REVOCATION_ENTRIES, now);
  revokedTokenHashes.set(tokenHash, now + REVOCATION_TTL_MS);
  verifiedTokenCache.delete(tokenHash);
}

export function revokeSessionKey(sessionKey: string, now = Date.now()): void {
  if (!sessionKey) return;
  pruneMapByExpiry(revokedSessionKeys, MAX_REVOCATION_ENTRIES, now);
  revokedSessionKeys.set(sessionKey, now + REVOCATION_TTL_MS);
  sessionBindings.delete(sessionKey);
}

export function revokeAllUserSessions(userId: string, now = Date.now()): void {
  if (!userId) return;
  if (userRevokedBeforeSec.size >= MAX_REVOCATION_ENTRIES) {
    const oldestKey = userRevokedBeforeSec.keys().next().value;
    if (oldestKey !== undefined) userRevokedBeforeSec.delete(oldestKey);
  }
  const watermarkSec = Math.floor(now / 1000) + 1;
  userRevokedBeforeSec.set(userId, watermarkSec);
  // Purge cached tokens and bindings belonging to this user
  for (const [tHash, entry] of verifiedTokenCache) {
    if (entry.userId === userId) verifiedTokenCache.delete(tHash);
  }
  for (const [sKey, binding] of sessionBindings) {
    if (binding.userId === userId) {
      revokedSessionKeys.set(sKey, now + REVOCATION_TTL_MS);
      sessionBindings.delete(sKey);
    }
  }
}

export function isRevoked(
  tokenHash: string,
  sessionKey: string,
  userId: string,
  iatSec?: number,
  now = Date.now(),
): boolean {
  const tokExp = revokedTokenHashes.get(tokenHash);
  if (tokExp !== undefined) {
    if (tokExp > now) return true;
    revokedTokenHashes.delete(tokenHash);
  }
  const sessExp = revokedSessionKeys.get(sessionKey);
  if (sessExp !== undefined) {
    if (sessExp > now) return true;
    revokedSessionKeys.delete(sessionKey);
  }
  const userWatermark = userRevokedBeforeSec.get(userId);
  if (userWatermark !== undefined && typeof iatSec === "number" && iatSec <= userWatermark) {
    return true;
  }
  return false;
}

export function isCrossSiteApiRequest(request: Request): boolean {
  const fetchSite = (request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return true;
  }

  const origin = (request.headers.get("origin") || "").trim();
  if (!origin) {
    return false;
  }
  if (origin === "null") {
    return true;
  }

  // `Sec-Fetch-Site` is a browser-enforced forbidden Fetch Metadata header that
  // cross-site JavaScript cannot forge. When a reverse proxy (Cloud Run, Vercel,
  // Cloudflare) rewrites the upstream `Host` header to an internal host like
  // `localhost:3000`, `Sec-Fetch-Site: same-origin` authoritatively proves same-origin.
  if (fetchSite === "same-origin") {
    return false;
  }

  try {
    const originUrl = new URL(origin);
    const reqUrl = new URL(request.url);
    const allowedHosts = new Set<string>();
    if (reqUrl.host) allowedHosts.add(reqUrl.host.toLowerCase());
    const hostHeader = (request.headers.get("host") || "").trim().toLowerCase();
    if (hostHeader) allowedHosts.add(hostHeader);
    const fwdHost = (request.headers.get("x-forwarded-host") || "")
      .split(",")[0]
      ?.trim()
      .toLowerCase();
    if (fwdHost) allowedHosts.add(fwdHost);
    const origHost = (request.headers.get("x-original-host") || "")
      .split(",")[0]
      ?.trim()
      .toLowerCase();
    if (origHost) allowedHosts.add(origHost);
    const forwardedHeader = request.headers.get("forwarded") || "";
    const fwdMatch = /host="?([^";,\s]+)"?/i.exec(forwardedHeader);
    if (fwdMatch?.[1]) {
      allowedHosts.add(fwdMatch[1].trim().toLowerCase());
    }

    return !allowedHosts.has(originUrl.host.toLowerCase());
  } catch {
    return true;
  }
}

export interface DpopVerificationResult {
  valid: boolean;
  present: boolean;
  jkt?: string;
  reason?: string;
}

export async function verifyDpopProofHeader(params: {
  proofHeader: string | null;
  method: string;
  pathname: string;
  accessToken: string;
  nowMs?: number;
}): Promise<DpopVerificationResult> {
  const { proofHeader, method, pathname, accessToken } = params;
  const nowMs = params.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  if (!proofHeader || !proofHeader.trim()) {
    return { valid: false, present: false, reason: "Missing DPoP proof" };
  }

  const parts = proofHeader.trim().split(".");
  if (parts.length !== 2) {
    return { valid: false, present: true, reason: "Malformed DPoP proof" };
  }

  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64 || payloadB64.length > 4096 || sigB64.length > 512) {
    return { valid: false, present: true, reason: "Invalid DPoP proof size" };
  }

  let payload: Record<string, unknown>;
  try {
    const decoded = new TextDecoder().decode(base64UrlToBytes(payloadB64));
    const parsed = JSON.parse(decoded) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return { valid: false, present: true, reason: "Invalid DPoP payload" };
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return { valid: false, present: true, reason: "Unparseable DPoP payload" };
  }

  if (payload.v !== 1) {
    return { valid: false, present: true, reason: "Unsupported DPoP version" };
  }

  if (typeof payload.htm !== "string" || payload.htm.toUpperCase() !== method.toUpperCase()) {
    return { valid: false, present: true, reason: "DPoP HTTP method mismatch" };
  }

  if (typeof payload.htu !== "string" || payload.htu !== pathname) {
    return { valid: false, present: true, reason: "DPoP path mismatch" };
  }

  if (typeof payload.iat !== "number" || Math.abs(nowSec - payload.iat) > DPOP_MAX_SKEW_SEC) {
    return { valid: false, present: true, reason: "DPoP proof expired or clock skewed" };
  }

  if (typeof payload.jti !== "string" || payload.jti.length < 8 || payload.jti.length > 128) {
    return { valid: false, present: true, reason: "Invalid DPoP jti" };
  }

  const expectedAth = await sha256Base64Url(accessToken.trim());
  if (typeof payload.ath !== "string" || payload.ath !== expectedAth) {
    return { valid: false, present: true, reason: "DPoP access-token hash mismatch" };
  }

  const jwk = payload.jwk as Record<string, unknown> | undefined;
  if (
    !jwk ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" ||
    !jwk.x ||
    !jwk.y
  ) {
    return { valid: false, present: true, reason: "Invalid DPoP EC P-256 key" };
  }

  let pubKey: CryptoKey;
  let sigBytes: Uint8Array;
  try {
    pubKey = await globalThis.crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    sigBytes = base64UrlToBytes(sigB64);
  } catch {
    return { valid: false, present: true, reason: "Failed to parse DPoP key or signature" };
  }

  const verified = await globalThis.crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    pubKey,
    sigBytes as unknown as BufferSource,
    new TextEncoder().encode(payloadB64),
  );
  if (!verified) {
    return { valid: false, present: true, reason: "DPoP signature verification failed" };
  }

  // Compute RFC 7638 canonical JWK thumbprint
  const canonicalJwk = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
  const jkt = await sha256Base64Url(canonicalJwk);

  // Enforce single-use jti replay protection scoped to this key thumbprint
  const replayKey = `${jkt}:${payload.jti}`;
  const existingExp = usedDpopJtis.get(replayKey);
  if (existingExp !== undefined && existingExp > nowMs) {
    return { valid: false, present: true, reason: "DPoP proof replay detected" };
  }
  pruneMapByExpiry(usedDpopJtis, MAX_DPOP_JTIS, nowMs);
  usedDpopJtis.set(replayKey, nowMs + (DPOP_MAX_SKEW_SEC + 30) * 1000);

  return { valid: true, present: true, jkt };
}

export async function enforceSessionBinding(params: {
  sessionKey: string;
  userId: string;
  tokenHash: string;
  accessToken: string;
  method: string;
  pathname: string;
  proofHeader: string | null;
  userAgent: string | null;
  nowMs?: number;
}): Promise<{ ok: true } | { ok: false; hijackDetected: boolean; reason: string }> {
  const nowMs = params.nowMs ?? Date.now();
  const uaFamily = extractUserAgentFamily(params.userAgent);
  const existing = sessionBindings.get(params.sessionKey);

  // Expire stale bindings older than 24h
  if (existing && nowMs - existing.lastSeenAt > SESSION_BINDING_TTL_MS) {
    sessionBindings.delete(params.sessionKey);
  }
  const activeBinding = sessionBindings.get(params.sessionKey);

  const proofResult = await verifyDpopProofHeader({
    proofHeader: params.proofHeader,
    method: params.method,
    pathname: params.pathname,
    accessToken: params.accessToken,
    nowMs,
  });

  // If a proof header was provided, it MUST be cryptographically valid
  if (proofResult.present && !proofResult.valid) {
    const isForgery =
      proofResult.reason === "DPoP access-token hash mismatch" ||
      proofResult.reason === "DPoP signature verification failed" ||
      proofResult.reason === "DPoP proof replay detected";
    if (activeBinding?.jkt || isForgery) {
      revokeSessionKey(params.sessionKey, nowMs);
      revokeTokenHash(params.tokenHash, nowMs);
    }
    return {
      ok: false,
      hijackDetected: Boolean(activeBinding?.jkt || isForgery),
      reason: proofResult.reason || "Invalid session proof",
    };
  }

  if (activeBinding) {
    // 1. If session is bound to a device DPoP key, every subsequent request MUST present a matching proof
    if (activeBinding.jkt) {
      if (!proofResult.valid || !proofResult.jkt || proofResult.jkt !== activeBinding.jkt) {
        // Compromised/stolen token replayed from another device or without device key!
        revokeSessionKey(params.sessionKey, nowMs);
        revokeTokenHash(params.tokenHash, nowMs);
        return {
          ok: false,
          hijackDetected: true,
          reason: "Session device binding mismatch detected",
        };
      }
    } else if (proofResult.valid && proofResult.jkt) {
      // Upgrade an unbound legacy session to strict DPoP key binding
      activeBinding.jkt = proofResult.jkt;
    }

    // 2. Coarse User-Agent family check (catches cross-OS/cross-browser/CLI replay)
    if (
      activeBinding.uaFamily !== "none" &&
      uaFamily !== "none" &&
      activeBinding.uaFamily !== uaFamily
    ) {
      revokeSessionKey(params.sessionKey, nowMs);
      revokeTokenHash(params.tokenHash, nowMs);
      return {
        ok: false,
        hijackDetected: true,
        reason: "Session client fingerprint mismatch detected",
      };
    }

    activeBinding.lastSeenAt = nowMs;
    return { ok: true };
  }

  // First authenticated call for this sessionKey: bind to device key (if present) and UA family
  if (sessionBindings.size >= MAX_SESSION_BINDINGS) {
    for (const [k, rec] of sessionBindings) {
      if (
        nowMs - rec.lastSeenAt > SESSION_BINDING_TTL_MS ||
        sessionBindings.size >= MAX_SESSION_BINDINGS
      ) {
        sessionBindings.delete(k);
      }
    }
  }
  sessionBindings.set(params.sessionKey, {
    userId: params.userId,
    jkt: proofResult.valid ? (proofResult.jkt ?? null) : null,
    uaFamily,
    boundAt: nowMs,
    lastSeenAt: nowMs,
  });

  return { ok: true };
}

function cacheVerifiedToken(tokenHash: string, entry: CachedVerifiedToken, now: number): void {
  if (verifiedTokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
    for (const [k, v] of verifiedTokenCache) {
      if (v.expiresAt <= now || verifiedTokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
        verifiedTokenCache.delete(k);
      }
    }
  }
  verifiedTokenCache.set(tokenHash, entry);
}

export async function authenticateApiRequest(
  request: Request,
  supabaseConfig: { url: string; anonKey: string },
  opts?: { skipCrossSiteCheck?: boolean },
): Promise<AuthGuardResult> {
  if (!opts?.skipCrossSiteCheck && isCrossSiteApiRequest(request)) {
    return {
      ok: false,
      status: 403,
      error: "Cross-site API request blocked",
      code: "CROSS_SITE_BLOCKED",
    };
  }

  const authHeader =
    request.headers.get("authorization") || request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return {
      ok: false,
      status: 401,
      error: "Unauthorized",
      code: "UNAUTHORIZED",
    };
  }

  const token = authHeader.slice("Bearer ".length).trim();
  if (!token || token.length > 8192) {
    return {
      ok: false,
      status: 401,
      error: "Unauthorized",
      code: "UNAUTHORIZED",
    };
  }

  const now = Date.now();
  const parsedClaims = parseJwtClaims(token);
  if (parsedClaims?.exp && parsedClaims.exp * 1000 <= now) {
    return {
      ok: false,
      status: 401,
      error: "Session expired. Please sign in again.",
      code: "TOKEN_EXPIRED",
    };
  }

  const tokenHash = await sha256Base64Url(token);

  let userId = "";
  let email: string | undefined;
  let claims: ParsedJwtClaims = parsedClaims ?? {};

  const cached = verifiedTokenCache.get(tokenHash);
  if (cached && cached.expiresAt > now) {
    userId = cached.userId;
    email = cached.email;
    claims = cached.claims;
  } else {
    const cleanUrl = cleanSupabaseEnvValue(supabaseConfig.url);
    const cleanAnonKey = cleanSupabaseEnvValue(supabaseConfig.anonKey);
    if (!cleanUrl || !cleanAnonKey) {
      return {
        ok: false,
        status: 401,
        error: "Unauthorized",
        code: "UNAUTHORIZED",
      };
    }

    try {
      const client = createClient<Database>(cleanUrl, cleanAnonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: createSupabaseOpaqueKeySafeFetch() },
      });

      const { data: claimData, error: claimErr } = await client.auth.getClaims(token);
      const claimSub = typeof claimData?.claims?.sub === "string" ? claimData.claims.sub : "";
      if (!claimErr && claimSub) {
        userId = claimSub;
        email = typeof claimData.claims.email === "string" ? claimData.claims.email : undefined;
        claims = {
          ...(parsedClaims ?? {}),
          ...(claimData.claims as ParsedJwtClaims),
        };
      } else {
        const { data: userData, error: userErr } = await client.auth.getUser(token);
        if (userErr || !userData?.user?.id) {
          return {
            ok: false,
            status: 401,
            error: "Unauthorized",
            code: "UNAUTHORIZED",
          };
        }
        userId = userData.user.id;
        email = userData.user.email ?? undefined;
        claims = {
          ...(parsedClaims ?? {}),
          sub: userId,
          email,
        };
      }

      const jwtExpMs =
        typeof claims.exp === "number" ? claims.exp * 1000 : now + MAX_TOKEN_CACHE_TTL_MS;
      const cacheExp = Math.min(now + MAX_TOKEN_CACHE_TTL_MS, jwtExpMs);
      if (cacheExp > now) {
        cacheVerifiedToken(tokenHash, { userId, email, claims, expiresAt: cacheExp }, now);
      }
    } catch {
      return {
        ok: false,
        status: 401,
        error: "Unauthorized",
        code: "UNAUTHORIZED",
      };
    }
  }

  const sessionKey = getSessionKeyFromClaims(userId, claims);
  if (isRevoked(tokenHash, sessionKey, userId, claims.iat, now)) {
    verifiedTokenCache.delete(tokenHash);
    return {
      ok: false,
      status: 401,
      error: "This session has been signed out. Please sign in again.",
      code: "SESSION_REVOKED",
    };
  }

  let pathname = "/";
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    pathname = "/";
  }

  const bindingCheck = await enforceSessionBinding({
    sessionKey,
    userId,
    tokenHash,
    accessToken: token,
    method: request.method,
    pathname,
    proofHeader: request.headers.get("x-pv-dpop") || request.headers.get("X-PV-DPoP"),
    userAgent: request.headers.get("user-agent"),
    nowMs: now,
  });

  if (!bindingCheck.ok) {
    return {
      ok: false,
      status: 401,
      error: bindingCheck.hijackDetected
        ? "Suspicious session activity detected. You have been signed out for your protection."
        : bindingCheck.reason,
      code: bindingCheck.hijackDetected ? "SESSION_HIJACK_DETECTED" : "UNAUTHORIZED",
    };
  }

  return {
    ok: true,
    session: {
      userId,
      email,
      token,
      tokenHash,
      sessionKey,
      claims,
    },
  };
}

// Test helper to reset in-memory state between unit tests
export function __resetSessionSecurityStateForTests(): void {
  verifiedTokenCache.clear();
  sessionBindings.clear();
  usedDpopJtis.clear();
  revokedTokenHashes.clear();
  revokedSessionKeys.clear();
  userRevokedBeforeSec.clear();
}

import { createFileRoute } from "@tanstack/react-router";
import { createClient, type User } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  B2_COMMUNITY_SCOPE,
  B2_SYNCED_TABLES,
  type B2Config,
  b2DeleteStorageObjects,
  b2GetStorageObject,
  b2GetTableStore,
  b2HeadStorageObject,
  b2PutStorageObject,
  b2SaveTableStore,
  createSignedProxyDownloadUrl,
  isB2CommunityTable,
  isB2SyncedTable,
  isChatSessionExpired,
  mergeB2AndSupabaseRows,
  readServerEnv,
  resolveB2Config,
  signServerIntegrityRecord,
  verifyServerIntegrityRecord,
  verifySignedProxyDownloadUrl,
  withUserTableLock,
} from "@/lib/b2-storage";
import { sendVaultLockoutEmail } from "@/lib/security-email";
import {
  computeVaultLockoutDurationMs,
  formatLockoutCountdown,
  INITIAL_MAX_PASSPHRASE_ATTEMPTS,
} from "@/lib/vault-lockout";
import {
  createEmptyLockoutState,
  readVaultLockoutState,
  saveVaultLockoutState,
  toClientLockoutStatus,
} from "@/lib/vault-lockout-server";
import {
  authenticateApiRequest,
  isCrossSiteApiRequest,
  revokeAllUserSessions,
  revokeSessionKey,
  revokeTokenHash,
  type ParsedJwtClaims,
  type VerifiedSessionContext,
} from "@/lib/session-security";

import {
  cleanSupabaseEnvValue,
  createSupabaseOpaqueKeySafeFetch,
  pickPreferredSupabaseSecretKey,
  pickPreferredSupabaseServerKey,
} from "@/lib/supabase-fetch";

function getSupabaseUrl(request: Request): string {
  return cleanSupabaseEnvValue(
    readServerEnv("SUPABASE_URL", request) ||
      readServerEnv("VITE_SUPABASE_URL", request) ||
      readServerEnv("NEXT_PUBLIC_SUPABASE_URL", request) ||
      (typeof process !== "undefined"
        ? process.env.SUPABASE_URL ||
          process.env.VITE_SUPABASE_URL ||
          process.env.NEXT_PUBLIC_SUPABASE_URL ||
          ""
        : ""),
  );
}

function getSupabaseSecretKey(request: Request): string {
  return pickPreferredSupabaseSecretKey([
    readServerEnv("SUPABASE_SECRET_KEY", request),
    readServerEnv("SUPABASE_SERVICE_ROLE_KEY", request),
    typeof process !== "undefined" ? process.env.SUPABASE_SECRET_KEY : "",
    typeof process !== "undefined" ? process.env.SUPABASE_SERVICE_ROLE_KEY : "",
  ]);
}

function getSupabaseAnonOrServiceKey(request: Request): string {
  return pickPreferredSupabaseServerKey([
    readServerEnv("SUPABASE_PUBLISHABLE_KEY", request),
    readServerEnv("VITE_SUPABASE_PUBLISHABLE_KEY", request),
    readServerEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", request),
    readServerEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY", request),
    readServerEnv("SUPABASE_ANON_KEY", request),
    readServerEnv("VITE_SUPABASE_ANON_KEY", request),
    readServerEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", request),
    readServerEnv("SUPABASE_SECRET_KEY", request),
    readServerEnv("SUPABASE_SERVICE_ROLE_KEY", request),
    typeof process !== "undefined" ? process.env.SUPABASE_PUBLISHABLE_KEY : "",
    typeof process !== "undefined" ? process.env.VITE_SUPABASE_PUBLISHABLE_KEY : "",
    typeof process !== "undefined" ? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY : "",
    typeof process !== "undefined" ? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY : "",
    typeof process !== "undefined" ? process.env.SUPABASE_ANON_KEY : "",
    typeof process !== "undefined" ? process.env.VITE_SUPABASE_ANON_KEY : "",
    typeof process !== "undefined" ? process.env.SUPABASE_SECRET_KEY : "",
    typeof process !== "undefined" ? process.env.SUPABASE_SERVICE_ROLE_KEY : "",
  ]);
}

const opaqueKeySafeFetch = createSupabaseOpaqueKeySafeFetch();

function getAdminClient(request: Request, bearerToken?: string) {
  const url = getSupabaseUrl(request);
  const serviceKey = getSupabaseSecretKey(request);
  const key = serviceKey || getSupabaseAnonOrServiceKey(request);

  if (!url || !key) {
    throw new Error("Supabase configuration missing on server");
  }

  const headers: Record<string, string> = {};
  if (!serviceKey && bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }

  return createClient<Database>(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: opaqueKeySafeFetch,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    },
  });
}

function getUserScopedClient(request: Request, bearerToken: string) {
  const url = getSupabaseUrl(request);
  const anonKey = getSupabaseAnonOrServiceKey(request);

  if (!url || !anonKey) {
    throw new Error("Supabase configuration missing on server");
  }

  return createClient<Database>(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: opaqueKeySafeFetch,
      headers: {
        Authorization: `Bearer ${bearerToken}`,
      },
    },
  });
}

const MAX_VERIFIED_TOKENS = 500;
const verifiedUserProfileCache = new Map<string, { user: User; expiresAt: number }>();

const USER_COUNT_CACHE_TTL_MS = 30_000;
let cachedUserCount: { count: number; fetchedAt: number } | null = null;

function isUpstreamNetworkError(err: unknown): boolean {
  if (!err) return false;
  const e = err as { message?: string; status?: number; name?: string; cause?: { code?: string } };
  const msg = String(e.message || "").toLowerCase();
  const code = String(e.cause?.code || "").toLowerCase();
  return (
    e.status === 0 ||
    msg.includes("fetch failed") ||
    msg.includes("failed to fetch") ||
    msg.includes("load failed") ||
    msg.includes("enotfound") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("networkerror") ||
    code === "enotfound" ||
    code === "econnrefused" ||
    code === "etimedout"
  );
}

const SUPABASE_UNREACHABLE_MESSAGE =
  "Unable to reach the authentication server. Your Supabase project may be paused or offline — please restore it in your Supabase dashboard.";

function cacheVerifiedUser(tokenHash: string, user: User, expiresAt: number) {
  if (verifiedUserProfileCache.size >= MAX_VERIFIED_TOKENS) {
    const now = Date.now();
    for (const [key, val] of verifiedUserProfileCache) {
      if (val.expiresAt <= now || verifiedUserProfileCache.size >= MAX_VERIFIED_TOKENS) {
        verifiedUserProfileCache.delete(key);
      }
    }
  }
  verifiedUserProfileCache.set(tokenHash, { user, expiresAt });
}

const DANGEROUS_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const TABLE_ALLOWED_COLUMNS: Record<string, ReadonlySet<string>> = {
  diary_entries: new Set([
    "id",
    "user_id",
    "title",
    "content",
    "mood",
    "entry_date",
    "folder_id",
    "image_path",
    "is_public",
    "visibility",
    "iv",
    "word_count",
    "music",
    "music_artist",
    "music_artwork_url",
    "music_preview_url",
    "music_track_id",
    "music_track_name",
    "created_at",
    "updated_at",
  ]),
  diary_folders: new Set(["id", "user_id", "name", "parent_id", "created_at", "updated_at"]),
  notes: new Set([
    "id",
    "user_id",
    "title",
    "content",
    "folder_id",
    "image_url",
    "iv",
    "tags",
    "created_at",
    "updated_at",
  ]),
  note_folders: new Set(["id", "user_id", "name", "parent_id", "created_at", "updated_at"]),
  gallery_images: new Set([
    "id",
    "user_id",
    "caption",
    "caption_iv",
    "iv",
    "mime",
    "storage_path",
    "created_at",
  ]),
  chat_sessions: new Set([
    "id",
    "user_id",
    "title",
    "title_iv",
    "created_at",
    "last_message_at",
    "updated_at",
  ]),
  chat_messages: new Set(["id", "user_id", "session_id", "role", "content", "iv", "created_at"]),
  blog_posts: new Set([
    "id",
    "user_id",
    "title",
    "content",
    "image_url",
    "tags",
    "notify_on_comment",
    "music_artist",
    "music_artwork_url",
    "music_preview_url",
    "music_track_id",
    "music_track_name",
    "created_at",
    "updated_at",
  ]),
  blog_comments: new Set([
    "id",
    "user_id",
    "post_id",
    "parent_id",
    "content",
    "created_at",
    "updated_at",
  ]),
  blog_likes: new Set(["id", "user_id", "post_id", "created_at"]),
  comment_votes: new Set(["id", "user_id", "comment_id", "value", "created_at"]),
  profiles: new Set(["id", "display_name", "tour_completed", "created_at", "updated_at"]),
};

function isTrustedMusicCdnUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 1024) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "apple.com" ||
      host.endsWith(".apple.com") ||
      host === "mzstatic.com" ||
      host.endsWith(".mzstatic.com")
    );
  } catch {
    return false;
  }
}

function sanitizeRecord(input: Record<string, unknown>, table?: string): Record<string, unknown> {
  const allowedCols = table ? TABLE_ALLOWED_COLUMNS[table] : undefined;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (DANGEROUS_OBJECT_KEYS.has(k)) continue;
    if (allowedCols && !allowedCols.has(k)) continue;
    if (k === "music_artwork_url" || k === "music_preview_url") {
      clean[k] = isTrustedMusicCdnUrl(v) ? v : null;
      continue;
    }
    if (k === "music" && v && typeof v === "object" && !Array.isArray(v)) {
      const m = v as Record<string, unknown>;
      clean[k] = {
        trackId: typeof m.trackId === "number" ? m.trackId : 0,
        trackName: typeof m.trackName === "string" ? m.trackName.slice(0, 300) : "",
        artistName: typeof m.artistName === "string" ? m.artistName.slice(0, 300) : "",
        collectionName:
          typeof m.collectionName === "string" ? m.collectionName.slice(0, 300) : undefined,
        artworkUrl: isTrustedMusicCdnUrl(m.artworkUrl) ? m.artworkUrl : "",
        previewUrl: isTrustedMusicCdnUrl(m.previewUrl) ? m.previewUrl : null,
      };
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

const SAFE_RASTER_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

function sanitizeDownloadContentType(
  rawType: string | undefined,
  bucket: string,
  path: string,
): string {
  const lowerPath = path.toLowerCase();
  if (bucket === "gallery" || lowerPath.endsWith(".bin")) {
    return "application/octet-stream";
  }
  const normalizedMime = (rawType || "").split(";")[0].trim().toLowerCase();
  if (SAFE_RASTER_IMAGE_MIMES.has(normalizedMime)) {
    return normalizedMime;
  }
  return "application/octet-stream";
}

function sanitizeUploadContentType(
  rawType: string | undefined,
  bucket: string,
  path: string,
): string {
  return sanitizeDownloadContentType(rawType, bucket, path);
}

const STORAGE_RATE_WINDOW_MS = 60_000;
const STORAGE_RATE_MAX_REQUESTS = 600;
const storageRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkStorageRateLimit(key: string): boolean {
  const now = Date.now();
  if (storageRateBuckets.size > 2000) {
    for (const [k, v] of storageRateBuckets) {
      if (v.resetAt <= now) storageRateBuckets.delete(k);
    }
  }
  const existing = storageRateBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    storageRateBuckets.set(key, { count: 1, resetAt: now + STORAGE_RATE_WINDOW_MS });
    return true;
  }
  existing.count += 1;
  return existing.count <= STORAGE_RATE_MAX_REQUESTS;
}

function normalizeStoragePath(p: string): string {
  if (typeof p !== "string" || !p || p.length > 512) return "";
  let decoded = p;
  try {
    for (let i = 0; i < 2; i++) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    return "";
  }
  const clean = decoded.replace(/^[/\\]+/, "").trim();
  if (!clean || clean.includes("\\") || clean.includes("..")) {
    return "";
  }
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return "";
    }
  }
  const segments = clean.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || DANGEROUS_OBJECT_KEYS.has(seg)) {
      return "";
    }
  }
  return clean;
}

const sqChallengeRateBuckets = new Map<string, { count: number; resetAt: number }>();
const sqVerifyFailureBuckets = new Map<
  string,
  { failures: number; lockedUntil: number; windowResetAt: number }
>();

function extractClientIp(request: Request): string {
  // Prefer edge/proxy-stamped headers over spoofable leftmost X-Forwarded-For entries
  const edgeIp =
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-vercel-forwarded-for") ||
    request.headers.get("x-real-ip");
  if (edgeIp && edgeIp.trim()) {
    return edgeIp.split(",")[0].trim().slice(0, 64);
  }
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const rightmost = parts[parts.length - 1];
    if (rightmost) return rightmost.slice(0, 64);
  }
  return "unknown-ip";
}

function checkSqChallengeLimit(key: string): boolean {
  const now = Date.now();
  if (sqChallengeRateBuckets.size > 2000) {
    for (const [k, v] of sqChallengeRateBuckets) {
      if (v.resetAt <= now) sqChallengeRateBuckets.delete(k);
    }
  }
  const existing = sqChallengeRateBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    sqChallengeRateBuckets.set(key, { count: 1, resetAt: now + 5 * 60_000 });
    return true;
  }
  existing.count += 1;
  return existing.count <= 12;
}

function isSqVerifyLockedOut(key: string): boolean {
  const now = Date.now();
  const entry = sqVerifyFailureBuckets.get(key);
  if (!entry) return false;
  if (entry.lockedUntil > now) return true;
  if (entry.windowResetAt <= now) {
    sqVerifyFailureBuckets.delete(key);
  }
  return false;
}

function recordSqVerifyFailure(key: string): void {
  const now = Date.now();
  if (sqVerifyFailureBuckets.size > 2000) {
    for (const [k, v] of sqVerifyFailureBuckets) {
      if (v.windowResetAt <= now && v.lockedUntil <= now) sqVerifyFailureBuckets.delete(k);
    }
  }
  const existing = sqVerifyFailureBuckets.get(key);
  if (!existing || existing.windowResetAt <= now) {
    sqVerifyFailureBuckets.set(key, {
      failures: 1,
      lockedUntil: 0,
      windowResetAt: now + 15 * 60_000,
    });
    return;
  }
  existing.failures += 1;
  if (existing.failures >= 5) {
    existing.lockedUntil = now + 15 * 60_000;
  }
}

function clearSqVerifyFailures(key: string): void {
  sqVerifyFailureBuckets.delete(key);
}

type SecurityPanelChallenge = {
  userId: string;
  startedAt: number;
  baselineLastSignInAt: string;
  baselineUpdatedAt: string;
  verifiedAt: number;
};

const MAX_SECURITY_PANEL_CHALLENGES = 2000;
const MAX_SQ_MEM_STORE = 1000;
const securityPanelChallenges = new Map<string, SecurityPanelChallenge>();
const securityQuestionsMemStore = new Map<string, Record<string, unknown>>();

function setSecurityPanelChallenge(userId: string, challenge: SecurityPanelChallenge) {
  if (securityPanelChallenges.size >= MAX_SECURITY_PANEL_CHALLENGES) {
    const now = Date.now();
    for (const [k, v] of securityPanelChallenges) {
      if (
        now - Math.max(v.startedAt, v.verifiedAt) > 60 * 60_000 ||
        securityPanelChallenges.size >= MAX_SECURITY_PANEL_CHALLENGES
      ) {
        securityPanelChallenges.delete(k);
      }
    }
  }
  securityPanelChallenges.set(userId, challenge);
}

function setSecurityQuestionsMem(key: string, record: Record<string, unknown>) {
  if (securityQuestionsMemStore.size >= MAX_SQ_MEM_STORE) {
    const oldest = securityQuestionsMemStore.keys().next().value;
    if (oldest !== undefined) securityQuestionsMemStore.delete(oldest);
  }
  securityQuestionsMemStore.set(key, record);
}

async function fetchLiveSupabaseAuthUser(
  request: Request,
  bearerToken: string,
): Promise<{
  id?: string;
  email?: string;
  last_sign_in_at?: string;
  updated_at?: string;
  confirmation_sent_at?: string;
  recovery_sent_at?: string;
  user_metadata?: Record<string, unknown>;
} | null> {
  const url = getSupabaseUrl(request).replace(/\/+$/, "");
  const anonKey = getSupabaseAnonOrServiceKey(request);
  if (!url || !anonKey || !bearerToken) return null;
  try {
    const res = await fetch(`${url}/auth/v1/user`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        apikey: anonKey,
        "Cache-Control": "no-cache",
      },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    if (!data || typeof data.id !== "string") return null;
    return {
      id: data.id,
      email: typeof data.email === "string" ? data.email : undefined,
      last_sign_in_at: typeof data.last_sign_in_at === "string" ? data.last_sign_in_at : undefined,
      updated_at: typeof data.updated_at === "string" ? data.updated_at : undefined,
      confirmation_sent_at:
        typeof data.confirmation_sent_at === "string" ? data.confirmation_sent_at : undefined,
      recovery_sent_at:
        typeof data.recovery_sent_at === "string" ? data.recovery_sent_at : undefined,
      user_metadata:
        data.user_metadata && typeof data.user_metadata === "object"
          ? (data.user_metadata as Record<string, unknown>)
          : undefined,
    };
  } catch {
    return null;
  }
}

async function updateLiveSupabaseAuthUserMetadata(
  request: Request,
  bearerToken: string,
  dataPatch: Record<string, unknown>,
): Promise<void> {
  const url = getSupabaseUrl(request).replace(/\/+$/, "");
  const anonKey = getSupabaseAnonOrServiceKey(request);
  if (!url || !anonKey || !bearerToken) return;
  try {
    await fetch(`${url}/auth/v1/user`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        apikey: anonKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ data: dataPatch }),
    });
  } catch {
    // ignore
  }
}

function isBlockedInternalStoragePath(path: string): boolean {
  return (
    !path ||
    path.startsWith("_") ||
    path.includes("security-questions.bin") ||
    path.includes("_security_questions") ||
    path.includes("_vault_lockout") ||
    path.includes("vault-lockout") ||
    path.includes("_security_panel_challenge")
  );
}

function isAllowedStoragePath(
  user: User,
  bucket: string,
  rawPath: string,
  isRead = false,
): boolean {
  const path = normalizeStoragePath(rawPath);
  if (!path || isBlockedInternalStoragePath(path)) return false;

  const userPrefix = `${user.id}/`;

  if (bucket === "gallery") {
    return path.startsWith(userPrefix);
  }

  if (bucket === "media") {
    if (isRead) {
      if (path.startsWith(userPrefix)) {
        return true;
      }
      // Only allow cross-user reads in "media" for public unencrypted community images
      return /\.(jpg|jpeg|png|webp|gif)$/i.test(path);
    }
    return path.startsWith(userPrefix);
  }

  return path.startsWith(userPrefix);
}

function extractBearerToken(request: Request): string {
  const authorization =
    request.headers.get("authorization") || request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return "";
  }
  return authorization.slice("Bearer ".length).trim();
}

type StorageAuthResult =
  | { ok: true; user: User; session: VerifiedSessionContext }
  | { ok: false; status: 401 | 403; error: string; code: string };

async function authenticateStorageRequest(
  request: Request,
  adminClient: ReturnType<typeof getAdminClient>,
): Promise<StorageAuthResult> {
  const supabaseUrl = getSupabaseUrl(request);
  const anonKey = getSupabaseAnonOrServiceKey(request);
  const guard = await authenticateApiRequest(request, { url: supabaseUrl, anonKey });
  if (!guard.ok) {
    return {
      ok: false,
      status: guard.status,
      error: guard.error,
      code: guard.code,
    };
  }

  const now = Date.now();
  const cached = verifiedUserProfileCache.get(guard.session.tokenHash);
  if (cached && cached.expiresAt > now) {
    return { ok: true, user: cached.user, session: guard.session };
  }

  let resolvedUser: User | null = null;
  try {
    // Prefer the user-scoped publishable client first so misconfigured/rotating secret keys never break reads
    const userClient = getUserScopedClient(request, guard.session.token);
    const { data, error } = await userClient.auth.getUser(guard.session.token);
    if (!error && data?.user?.id === guard.session.userId) {
      resolvedUser = data.user;
    }
  } catch {
    // fall through to admin client / verified claims
  }

  if (!resolvedUser) {
    try {
      const { data, error } = await adminClient.auth.getUser(guard.session.token);
      if (!error && data?.user?.id === guard.session.userId) {
        resolvedUser = data.user;
      }
    } catch {
      // fall through to verified claims
    }
  }

  // `authenticateApiRequest` already cryptographically verified the JWT via Supabase JWKS (`getClaims`)
  // or `getUser`. If the secondary profile fetch failed transiently, synthesize a verified minimal User.
  if (!resolvedUser && guard.session.userId) {
    resolvedUser = {
      id: guard.session.userId,
      email: guard.session.email,
      aud: "authenticated",
      app_metadata: {},
      user_metadata: {},
      created_at: "",
    } as User;
  }

  if (!resolvedUser) {
    return { ok: false, status: 401, error: "Unauthorized", code: "UNAUTHORIZED" };
  }

  const jwtExpMs =
    typeof guard.session.claims.exp === "number" ? guard.session.claims.exp * 1000 : now + 60_000;
  const cacheExp = Math.min(now + 60_000, jwtExpMs);
  if (cacheExp > now) {
    cacheVerifiedUser(guard.session.tokenHash, resolvedUser, cacheExp);
  }
  return { ok: true, user: resolvedUser, session: guard.session };
}

const ALLOWED_BUCKETS = new Set(["gallery", "media"]);

const JSON_SECURITY_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function parseScalar(raw: string): unknown {
  if (raw === "null") return null;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return raw;
}

function matchesPostgrestCondition(
  row: Record<string, unknown>,
  col: string,
  expr: string,
): boolean {
  const val = row[col];
  if (expr.startsWith("not.")) {
    return !matchesPostgrestCondition(row, col, expr.slice(4));
  }
  if (expr.startsWith("eq.")) {
    const target = parseScalar(expr.slice(3));
    if (target === null) return val === null || val === undefined;
    return String(val ?? "") === String(target);
  }
  if (expr.startsWith("neq.")) {
    const target = parseScalar(expr.slice(4));
    if (target === null) return val !== null && val !== undefined;
    return String(val ?? "") !== String(target);
  }
  if (expr.startsWith("is.")) {
    const target = parseScalar(expr.slice(3));
    return (val ?? null) === target;
  }
  if (expr.startsWith("gte.")) {
    const target = expr.slice(4);
    if (val === null || val === undefined) return false;
    return String(val) >= target;
  }
  if (expr.startsWith("lte.")) {
    const target = expr.slice(4);
    if (val === null || val === undefined) return false;
    return String(val) <= target;
  }
  if (expr.startsWith("lt.")) {
    const target = expr.slice(3);
    if (val === null || val === undefined) return false;
    return String(val) < target;
  }
  if (expr.startsWith("in.(") && expr.endsWith(")")) {
    const inner = expr.slice(4, -1);
    if (!inner.trim()) return false;
    const items = inner.split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
    return items.includes(String(val ?? ""));
  }
  return true;
}

function filterRowsByQueryParams(
  rows: Record<string, unknown>[],
  params: URLSearchParams,
): Record<string, unknown>[] {
  const reserved = new Set([
    "action",
    "table",
    "method",
    "bucket",
    "path",
    "select",
    "order",
    "limit",
    "offset",
    "on_conflict",
    "publicFeed",
  ]);
  return rows.filter((row) => {
    for (const [key, value] of params.entries()) {
      if (reserved.has(key) || key === "or" || key === "and") continue;
      if (!matchesPostgrestCondition(row, key, value)) return false;
    }
    return true;
  });
}

function sanitizeAnonymousDiaryRow(r: Record<string, unknown>): Record<string, unknown> {
  return {
    id: r.id,
    user_id: "_anonymous",
    title: r.title ?? null,
    content: r.content ?? "",
    mood: r.mood ?? null,
    entry_date: r.entry_date ?? null,
    created_at: r.created_at ?? null,
    updated_at: r.updated_at ?? r.created_at ?? null,
    is_public: true,
    visibility: "public_anon",
    image_path: null,
    music: r.music ?? null,
    iv: null,
    folder_id: null,
  };
}

type SupabaseTableQueryResult = {
  rows: Record<string, unknown>[];
  ok: boolean;
};

async function queryUserRowsWithClient(
  client: ReturnType<typeof getUserScopedClient>,
  userId: string,
  table: string,
): Promise<SupabaseTableQueryResult> {
  if (table === "profiles") {
    const { data, error } = await client
      .from("profiles")
      .select("id, display_name, tour_completed, created_at, updated_at")
      .limit(1000);
    if (error) return { rows: [], ok: false };
    return {
      ok: true,
      rows: ((data ?? []) as unknown as Record<string, unknown>[]).map((r) =>
        r.id === userId
          ? r
          : {
              id: r.id,
              display_name: r.display_name ?? null,
              created_at: r.created_at ?? null,
              updated_at: r.updated_at ?? null,
            },
      ),
    };
  }
  if (isB2CommunityTable(table)) {
    const { data, error } = await (
      client.from(table as "blog_posts") as ReturnType<typeof client.from>
    )
      .select("*")
      .order("created_at", { ascending: false })
      .limit(500);
    if (error) return { rows: [], ok: false };
    return { ok: true, rows: (data ?? []) as unknown as Record<string, unknown>[] };
  }
  if (table === "chat_messages") {
    const { data, error } = await client
      .from("chat_messages")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: true });
    if (error) return { rows: [], ok: false };
    const rows = (data ?? []) as unknown as Record<string, unknown>[];
    return { ok: true, rows: rows.filter((r) => String(r.user_id ?? "") === userId) };
  }
  const { data, error } = await (client.from(table as "notes") as ReturnType<typeof client.from>)
    .select("*")
    .eq("user_id" as never, userId as never);
  if (error) return { rows: [], ok: false };
  const rows = (data ?? []) as unknown as Record<string, unknown>[];
  return { ok: true, rows: rows.filter((r) => String(r.user_id ?? "") === userId) };
}

async function fetchUserRowsFromSupabase(
  request: Request,
  bearerToken: string,
  userId: string,
  table: string,
): Promise<SupabaseTableQueryResult> {
  try {
    const userClient = getUserScopedClient(request, bearerToken);
    const res = await queryUserRowsWithClient(userClient, userId, table);
    if (res.ok) return res;
  } catch {
    // fall through to service-key fallback below
  }

  // Fallback: if the user-scoped query failed and a server secret key is configured,
  // query with the secret client strictly scoped to the verified `userId`.
  if (getSupabaseSecretKey(request)) {
    try {
      const adminClient = getAdminClient(request);
      const adminRes = await queryUserRowsWithClient(adminClient, userId, table);
      if (adminRes.ok) return adminRes;
    } catch {
      // fall through
    }
  }

  return { rows: [], ok: false };
}

async function syncPublicDiaryEntriesToCommunityStore(
  b2Config: B2Config,
  userId: string,
  userDiaryRows: Record<string, unknown>[],
  deletedDiaryIds: Record<string, string>,
): Promise<void> {
  await withUserTableLock(B2_COMMUNITY_SCOPE, "public_diary_entries", async () => {
    try {
      const existingDoc = await b2GetTableStore(
        b2Config,
        B2_COMMUNITY_SCOPE,
        "public_diary_entries",
      ).catch(() => null);
      const nowIso = new Date().toISOString();
      const deletedIds: Record<string, string> = {
        ...(existingDoc?.deletedIds ?? {}),
      };
      const rowsById = new Map<string, Record<string, unknown>>();
      const otherUserOwnedIds = new Set<string>();

      for (const r of existingDoc?.rows ?? []) {
        const id = typeof r.id === "string" ? r.id : "";
        if (!id || deletedIds[id]) continue;
        // Keep other users' public entries; we will refresh current user's public entries below
        if (r.user_id !== userId && r.is_public === true && !r.iv) {
          rowsById.set(id, r);
          otherUserOwnedIds.add(id);
        } else if (r.user_id === userId) {
          // Tentatively mark removed unless re-added as public below
          deletedIds[id] = nowIso;
        }
      }

      // Only apply current user's deletions to IDs not owned by another user
      for (const [delId, delTs] of Object.entries(deletedDiaryIds)) {
        if (!otherUserOwnedIds.has(delId)) {
          deletedIds[delId] = delTs;
        }
      }

      for (const r of userDiaryRows) {
        const id = typeof r.id === "string" ? r.id : "";
        if (!id || otherUserOwnedIds.has(id)) continue;
        if (r.is_public === true && !r.iv) {
          delete deletedIds[id];
          rowsById.set(id, { ...r, user_id: userId });
        } else {
          rowsById.delete(id);
          deletedIds[id] = nowIso;
        }
      }

      await b2SaveTableStore(b2Config, {
        version: 1,
        table: "public_diary_entries",
        userId: B2_COMMUNITY_SCOPE,
        updatedAt: nowIso,
        rows: Array.from(rowsById.values()),
        deletedIds,
      });
    } catch {
      // Ignore community sync transient error without leaking details to logs
    }
  });
}

async function purgeChatSessionsAndMessages(
  request: Request,
  bearerToken: string,
  userId: string,
  b2Config: B2Config | null,
  sessionIds: string[],
): Promise<void> {
  if (sessionIds.length === 0) return;
  const sessionIdSet = new Set(sessionIds);
  const nowIso = new Date().toISOString();

  // 1. Delete from Supabase (chat_messages and chat_sessions)
  try {
    const userClient = getUserScopedClient(request, bearerToken);
    await userClient
      .from("chat_messages")
      .delete()
      .in("session_id", sessionIds)
      .eq("user_id", userId);
    await userClient.from("chat_sessions").delete().in("id", sessionIds).eq("user_id", userId);
  } catch {
    // ignore Supabase errors
  }

  // 2. Cascade-delete messages belonging to these sessions in R2 / Backblaze B2
  if (b2Config) {
    await withUserTableLock(userId, "chat_messages", async () => {
      try {
        const msgDoc = await b2GetTableStore(b2Config, userId, "chat_messages");
        if (!msgDoc) return;
        let changed = false;
        const remainingRows: Record<string, unknown>[] = [];
        for (const r of msgDoc.rows) {
          const sid = typeof r.session_id === "string" ? r.session_id : "";
          const mid = typeof r.id === "string" ? r.id : "";
          if (sid && sessionIdSet.has(sid)) {
            if (mid) msgDoc.deletedIds[mid] = nowIso;
            changed = true;
          } else {
            remainingRows.push(r);
          }
        }
        if (changed) {
          msgDoc.rows = remainingRows;
          msgDoc.updatedAt = nowIso;
          await b2SaveTableStore(b2Config, msgDoc);
        }
      } catch {
        // ignore B2 cascade errors
      }
    });
  }
}

export const Route = createFileRoute("/api/storage-proxy")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => {
        const reqOrigin = request.headers.get("origin");
        const selfOrigin = new URL(request.url).origin;
        const headers: Record<string, string> = {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers":
            "authorization, content-type, apikey, x-client-info, x-pv-dpop",
          Vary: "Origin",
        };
        if (reqOrigin && reqOrigin === selfOrigin) {
          headers["Access-Control-Allow-Origin"] = reqOrigin;
        }
        return new Response(null, {
          status: 204,
          headers,
        });
      },

      // GET handler for downloading encrypted objects from Backblaze B2 (with automatic Supabase fallback & migration)
      GET: async ({ request }) => {
        try {
          const url = new URL(request.url);
          const action = url.searchParams.get("action") || "download";

          if (action === "b2-status") {
            const bearerToken = extractBearerToken(request);
            const adminClient = getAdminClient(request, bearerToken);
            const authResult = await authenticateStorageRequest(request, adminClient);
            if (!authResult.ok) {
              return new Response(
                JSON.stringify({ error: authResult.error, code: authResult.code }),
                {
                  status: authResult.status,
                  headers: {
                    ...JSON_SECURITY_HEADERS,
                    "X-PV-Session-Error": authResult.code,
                  },
                },
              );
            }
            const b2Config = await resolveB2Config(request);
            return new Response(
              JSON.stringify({
                configured: Boolean(b2Config),
              }),
              { status: 200, headers: JSON_SECURITY_HEADERS },
            );
          }

          if (action === "user-count") {
            const bearerToken = extractBearerToken(request);
            const adminClient = getAdminClient(request, bearerToken);
            const authResult = await authenticateStorageRequest(request, adminClient);
            if (!authResult.ok) {
              return new Response(
                JSON.stringify({ error: authResult.error, code: authResult.code }),
                {
                  status: authResult.status,
                  headers: {
                    ...JSON_SECURITY_HEADERS,
                    "X-PV-Session-Error": authResult.code,
                  },
                },
              );
            }
            const user = authResult.user;
            if (!checkStorageRateLimit(`uc:${user.id}`)) {
              return new Response(JSON.stringify({ error: "Too many requests" }), {
                status: 429,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            if (
              cachedUserCount &&
              Date.now() - cachedUserCount.fetchedAt < USER_COUNT_CACHE_TTL_MS
            ) {
              return new Response(JSON.stringify({ count: cachedUserCount.count }), {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            let count: number | null = null;
            const hasServiceRoleKey = Boolean(getSupabaseSecretKey(request));

            if (hasServiceRoleKey) {
              try {
                const { data, error } = await adminClient.auth.admin.listUsers({
                  page: 1,
                  perPage: 1,
                });
                if (!error && data) {
                  const total = (data as { total?: number }).total;
                  if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
                    count = total;
                  } else {
                    let sum = 0;
                    let page = 1;
                    while (page <= 50) {
                      const pageRes = await adminClient.auth.admin.listUsers({
                        page,
                        perPage: 1000,
                      });
                      if (pageRes.error || !pageRes.data?.users) break;
                      sum += pageRes.data.users.length;
                      if (pageRes.data.users.length < 1000) break;
                      page += 1;
                    }
                    count = sum;
                  }
                }
              } catch {
                // Fall back to exact profiles count below
              }
            }

            if (count === null) {
              try {
                const { count: profileCount, error } = await adminClient
                  .from("profiles")
                  .select("id", { count: "exact", head: true });
                if (!error && typeof profileCount === "number") {
                  count = profileCount;
                }
              } catch {
                // Fall back to user-scoped profiles count below
              }
            }

            if (count === null && bearerToken) {
              try {
                const userClient = getUserScopedClient(request, bearerToken);
                const { count: profileCount, error } = await userClient
                  .from("profiles")
                  .select("id", { count: "exact", head: true });
                if (!error && typeof profileCount === "number") {
                  count = profileCount;
                }
              } catch {
                // ignore
              }
            }

            const finalCount = Math.max(1, count ?? 1);
            cachedUserCount = { count: finalCount, fetchedAt: Date.now() };
            return new Response(JSON.stringify({ count: finalCount }), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          if (action !== "download") {
            return new Response(JSON.stringify({ error: "Unsupported GET action" }), {
              status: 400,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          const bucket = url.searchParams.get("bucket") || "gallery";
          const rawPath = url.searchParams.get("path") || "";
          const safePath = normalizeStoragePath(rawPath);
          const exp = url.searchParams.get("exp") || "";
          const sig = url.searchParams.get("sig") || "";

          if (!ALLOWED_BUCKETS.has(bucket) || !safePath || isBlockedInternalStoragePath(safePath)) {
            return new Response(JSON.stringify({ error: "Invalid bucket or path" }), {
              status: 400,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          const bearerToken = extractBearerToken(request);
          const adminClient = getAdminClient(request, bearerToken);
          let authorized = false;

          if (exp && sig) {
            authorized = await verifySignedProxyDownloadUrl(request, bucket, safePath, exp, sig);
          }
          if (!authorized) {
            const authResult = await authenticateStorageRequest(request, adminClient);
            if (authResult.ok && isAllowedStoragePath(authResult.user, bucket, safePath, true)) {
              authorized = true;
            } else if (!authResult.ok && authResult.code === "SESSION_HIJACK_DETECTED") {
              return new Response(
                JSON.stringify({ error: authResult.error, code: authResult.code }),
                {
                  status: authResult.status,
                  headers: {
                    ...JSON_SECURITY_HEADERS,
                    "X-PV-Session-Error": authResult.code,
                  },
                },
              );
            }
          }

          if (!authorized) {
            return new Response(JSON.stringify({ error: "Unauthorized object download" }), {
              status: 403,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          const b2Config = await resolveB2Config(request);
          const isMutableTracker =
            safePath.endsWith("vault-trackers.bin") || safePath.endsWith("gallery-folders.bin");
          const cacheHeader = isMutableTracker
            ? "no-store, no-cache, must-revalidate, private"
            : "private, max-age=3600";

          // 1. Try Backblaze B2 first if configured
          if (b2Config) {
            try {
              const b2Obj = await b2GetStorageObject(b2Config, bucket, safePath);
              if (b2Obj) {
                const safeMime = sanitizeDownloadContentType(b2Obj.contentType, bucket, safePath);
                return new Response(b2Obj.buffer, {
                  status: 200,
                  headers: {
                    "Content-Type": safeMime,
                    "Cache-Control": cacheHeader,
                    "X-Content-Type-Options": "nosniff",
                    "Content-Security-Policy": "default-src 'none'; sandbox",
                    "Cross-Origin-Resource-Policy": "same-origin",
                    "Content-Disposition":
                      safeMime === "application/octet-stream" ? "attachment" : "inline",
                  },
                });
              }
            } catch {
              // Fallback to Supabase Storage silently
            }
          }

          // 2. Fallback to Supabase Storage (and auto-migrate into Backblaze B2 if found!)
          const { data: sbBlob, error: sbErr } = await adminClient.storage
            .from(bucket)
            .download(safePath);

          if (sbErr || !sbBlob) {
            return new Response(JSON.stringify({ error: "Object not found" }), {
              status: 404,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          const buffer = await sbBlob.arrayBuffer();
          const safeMime = sanitizeDownloadContentType(sbBlob.type, bucket, safePath);

          if (b2Config) {
            // Copy existing Supabase object into Backblaze B2 in the background so it is migrated
            void b2PutStorageObject(b2Config, bucket, safePath, buffer, safeMime).catch(() => {});
          }

          return new Response(buffer, {
            status: 200,
            headers: {
              "Content-Type": safeMime,
              "Cache-Control": cacheHeader,
              "X-Content-Type-Options": "nosniff",
              "Content-Security-Policy": "default-src 'none'; sandbox",
              "Cross-Origin-Resource-Policy": "same-origin",
              "Content-Disposition":
                safeMime === "application/octet-stream" ? "attachment" : "inline",
            },
          });
        } catch {
          return new Response(
            JSON.stringify({
              error: "Internal download error",
            }),
            { status: 500, headers: JSON_SECURITY_HEADERS },
          );
        }
      },

      POST: async ({ request }) => {
        try {
          const url = new URL(request.url);
          const action = url.searchParams.get("action") || "upload";
          const bucket = url.searchParams.get("bucket") || "gallery";
          const path = url.searchParams.get("path") || "";

          const b2Config = await resolveB2Config(request);
          if (isCrossSiteApiRequest(request)) {
            return new Response(
              JSON.stringify({
                error: "Cross-site API request blocked",
                code: "CROSS_SITE_BLOCKED",
              }),
              {
                status: 403,
                headers: {
                  ...JSON_SECURITY_HEADERS,
                  "X-PV-Session-Error": "CROSS_SITE_BLOCKED",
                },
              },
            );
          }

          const bearerToken = extractBearerToken(request);
          const adminClient = getAdminClient(request, bearerToken);

          const hashEmailIdentifier = async (rawEmail: string): Promise<string> => {
            const clean = rawEmail.trim().toLowerCase();
            if (!clean || !clean.includes("@") || clean.length > 254) return "";
            const digest = await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(`papervault:sq:v1:${clean}`),
            );
            const bytes = new Uint8Array(digest);
            let hex = "";
            for (let i = 0; i < bytes.length; i++) {
              hex += bytes[i].toString(16).padStart(2, "0");
            }
            return hex;
          };

          const extractSqRecordTs = (rec: Record<string, unknown> | null | undefined): number => {
            if (!rec || typeof rec !== "object") return -1;
            const raw =
              typeof rec.updated_at === "string"
                ? rec.updated_at
                : typeof rec.deleted_at === "string"
                  ? rec.deleted_at
                  : typeof rec.created_at === "string"
                    ? rec.created_at
                    : "";
            const ts = raw ? Date.parse(raw) : 0;
            if (Number.isNaN(ts) || ts > Date.now() + 60_000) return -1;
            return ts;
          };

          const canonicalizeSqRecord = (rec: Record<string, unknown>): string => {
            if (rec.deleted === true) {
              return JSON.stringify([
                "deleted",
                rec.user_id ?? "",
                rec.email_hash ?? "",
                rec.deleted_at ?? "",
                rec.updated_at ?? "",
              ]);
            }
            const qs = Array.isArray(rec.questions)
              ? (rec.questions as Record<string, unknown>[]).map((q) => [
                  q.id ?? "",
                  q.question ?? "",
                  q.salt ?? "",
                  q.verifier ?? "",
                ])
              : [];
            return JSON.stringify([
              "active",
              rec.user_id ?? "",
              rec.email_hash ?? "",
              qs,
              rec.combined_salt ?? "",
              rec.verifier_salt ?? "",
              rec.combined_verifier ?? "",
              rec.created_at ?? "",
              rec.updated_at ?? "",
              rec.expires_at ?? "",
            ]);
          };

          const isTrustedSqCandidate = async (
            cand: Record<string, unknown>,
            isUserWritablePath: boolean,
            hasTrustedServerRecord: boolean,
          ): Promise<boolean> => {
            if (extractSqRecordTs(cand) < 0) return false;
            if (typeof cand._server_sig === "string") {
              return verifyServerIntegrityRecord(
                "security-questions",
                canonicalizeSqRecord(cand),
                cand._server_sig,
                request,
              );
            }
            // Never allow an unsigned user-writable blob to override a server-owned record
            if (isUserWritablePath && hasTrustedServerRecord) {
              return false;
            }
            return true;
          };

          const collectSecurityQuestionsCandidatesAtPath = async (
            objectPath: string,
            userScopedClient?: ReturnType<typeof getUserScopedClient> | null,
          ): Promise<Record<string, unknown>[]> => {
            const candidates: Record<string, unknown>[] = [];
            const mem = securityQuestionsMemStore.get(objectPath);
            if (mem) candidates.push(mem);

            const tasks: Promise<void>[] = [];

            if (b2Config) {
              for (const bucketName of ["media", "gallery"] as const) {
                tasks.push(
                  b2GetStorageObject(b2Config, bucketName, objectPath)
                    .then((b2Obj) => {
                      if (!b2Obj) return;
                      const text = new TextDecoder().decode(b2Obj.buffer);
                      const parsed = JSON.parse(text) as Record<string, unknown>;
                      if (parsed && typeof parsed === "object") {
                        candidates.push(parsed);
                      }
                    })
                    .catch(() => {}),
                );
              }
            }

            const clients = userScopedClient ? [adminClient, userScopedClient] : [adminClient];
            for (const client of clients) {
              for (const bucketName of ["gallery", "media"] as const) {
                tasks.push(
                  client.storage
                    .from(bucketName)
                    .download(objectPath)
                    .then(async ({ data: sbBlob, error: sbErr }) => {
                      if (sbErr || !sbBlob) return;
                      const text = await sbBlob.text();
                      const parsed = JSON.parse(text) as Record<string, unknown>;
                      if (parsed && typeof parsed === "object") {
                        candidates.push(parsed);
                      }
                    })
                    .catch(() => {}),
                );
              }
            }

            await Promise.allSettled(tasks);
            return candidates;
          };

          const readSecurityQuestionsBlob = async (
            objectPath: string,
            userScopedClient?: ReturnType<typeof getUserScopedClient> | null,
          ): Promise<Record<string, unknown> | null> => {
            const candidates = await collectSecurityQuestionsCandidatesAtPath(
              objectPath,
              userScopedClient,
            );
            let best: Record<string, unknown> | null = null;
            let bestTs = -1;
            for (const cand of candidates) {
              const ts = extractSqRecordTs(cand);
              if (ts >= 0 && (!best || ts > bestTs)) {
                best = cand;
                bestTs = ts;
              }
            }
            if (best) {
              setSecurityQuestionsMem(objectPath, best);
            }
            return best;
          };

          const readLatestSecurityQuestionsRecord = async (params: {
            userId?: string;
            emailHash?: string;
            userScopedClient?: ReturnType<typeof getUserScopedClient> | null;
          }): Promise<{ record: Record<string, unknown> | null; isDeleted: boolean }> => {
            const [serverOnlyList, userWritableList] = await Promise.all([
              params.emailHash
                ? collectSecurityQuestionsCandidatesAtPath(
                    `_security_questions/${params.emailHash}.bin`,
                    null,
                  )
                : Promise.resolve([]),
              params.userId
                ? collectSecurityQuestionsCandidatesAtPath(
                    `${params.userId}/security-questions.bin`,
                    params.userScopedClient,
                  )
                : Promise.resolve([]),
            ]);

            const validServerCandidates: Record<string, unknown>[] = [];
            for (const cand of serverOnlyList) {
              if (
                params.userId &&
                typeof cand.user_id === "string" &&
                cand.user_id &&
                cand.user_id !== params.userId
              ) {
                continue;
              }
              if (await isTrustedSqCandidate(cand, false, false)) {
                validServerCandidates.push(cand);
              }
            }

            const hasServerRecord = validServerCandidates.length > 0;
            const validUserCandidates: Record<string, unknown>[] = [];
            for (const cand of userWritableList) {
              if (
                params.userId &&
                typeof cand.user_id === "string" &&
                cand.user_id &&
                cand.user_id !== params.userId
              ) {
                continue;
              }
              if (await isTrustedSqCandidate(cand, true, hasServerRecord)) {
                validUserCandidates.push(cand);
              }
            }

            let best: Record<string, unknown> | null = null;
            let bestTs = -1;
            for (const cand of [...validServerCandidates, ...validUserCandidates]) {
              const ts = extractSqRecordTs(cand);
              if (!best || ts > bestTs) {
                best = cand;
                bestTs = ts;
              }
            }

            if (!best) {
              return { record: null, isDeleted: false };
            }

            if (params.userId) {
              setSecurityQuestionsMem(`${params.userId}/security-questions.bin`, best);
            }
            if (params.emailHash) {
              setSecurityQuestionsMem(`_security_questions/${params.emailHash}.bin`, best);
            }

            if (best.deleted === true) {
              return { record: null, isDeleted: true };
            }
            return { record: best, isDeleted: false };
          };

          const writeSecurityQuestionsBlob = async (
            objectPath: string,
            payloadObj: Record<string, unknown>,
            userScopedClient?: ReturnType<typeof getUserScopedClient> | null,
          ): Promise<void> => {
            setSecurityQuestionsMem(objectPath, payloadObj);
            const serialized = JSON.stringify(payloadObj);
            const bytes = new TextEncoder().encode(serialized);
            const blob = new Blob([bytes], { type: "application/octet-stream" });

            const writes: Promise<void>[] = [];

            if (b2Config) {
              writes.push(
                b2PutStorageObject(
                  b2Config,
                  "media",
                  objectPath,
                  bytes,
                  "application/octet-stream",
                ).catch(() => {}),
              );
              // Keep any legacy gallery copy in sync if present
              writes.push(
                b2HeadStorageObject(b2Config, "gallery", objectPath)
                  .then((exists) => {
                    if (exists) {
                      return b2PutStorageObject(
                        b2Config,
                        "gallery",
                        objectPath,
                        bytes,
                        "application/octet-stream",
                      );
                    }
                  })
                  .catch(() => {}),
              );
            }

            const clients = userScopedClient ? [adminClient, userScopedClient] : [adminClient];
            for (const bucketName of ["gallery", "media"] as const) {
              writes.push(
                (async () => {
                  for (const client of clients) {
                    try {
                      const { error: upErr } = await client.storage
                        .from(bucketName)
                        .upload(objectPath, blob, {
                          contentType: "application/octet-stream",
                          cacheControl: "0",
                          upsert: true,
                        });
                      if (!upErr) return;
                      await client.storage
                        .from(bucketName)
                        .remove([objectPath])
                        .catch(() => {});
                      const { error: retryErr } = await client.storage
                        .from(bucketName)
                        .upload(objectPath, blob, {
                          contentType: "application/octet-stream",
                          cacheControl: "0",
                          upsert: true,
                        });
                      if (!retryErr) return;
                    } catch {
                      // try next client
                    }
                  }
                })(),
              );
            }

            await Promise.allSettled(writes);
          };

          const constantTimeEq = (a: string, b: string): boolean => {
            if (!a || !b) return false;
            const maxLen = Math.max(a.length, b.length);
            let diff = a.length ^ b.length;
            for (let i = 0; i < maxLen; i++) {
              diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
            }
            return diff === 0;
          };

          const verifyRecordAgainstSubmitted = (
            record: Record<string, unknown> | null,
            submittedVerifiers: unknown,
            submittedCombined: unknown,
          ): boolean => {
            const storedQuestions = Array.isArray(record?.questions)
              ? (record.questions as { verifier?: string }[])
              : [];
            const verArr = Array.isArray(submittedVerifiers) ? submittedVerifiers : [];
            const storedCombined =
              typeof record?.combined_verifier === "string" ? record.combined_verifier : "";
            const subCombined = typeof submittedCombined === "string" ? submittedCombined : "";

            if (
              !record ||
              storedQuestions.length !== 3 ||
              verArr.length !== 3 ||
              !storedCombined ||
              !subCombined
            ) {
              return false;
            }

            let allMatch = constantTimeEq(subCombined, storedCombined);
            for (let i = 0; i < 3; i++) {
              if (
                !constantTimeEq(String(verArr[i] || ""), String(storedQuestions[i]?.verifier || ""))
              ) {
                allMatch = false;
              }
            }
            return allMatch;
          };

          // Unauthenticated Pre-Auth Actions for "Forgot Password" on /auth
          if (action === "security-questions-challenge") {
            const clientIp = extractClientIp(request);
            const body = (await request.json().catch(() => ({}))) as { email?: string };
            const emailHash = await hashEmailIdentifier(body.email || "");
            if (
              !emailHash ||
              !checkSqChallengeLimit(`ip:${clientIp}`) ||
              !checkSqChallengeLimit(`em:${emailHash}`)
            ) {
              return new Response(JSON.stringify({ configured: false }), {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              });
            }
            const { record } = await readLatestSecurityQuestionsRecord({ emailHash });
            const questions = Array.isArray(record?.questions)
              ? (record.questions as { id?: string; question?: string; salt?: string }[])
              : [];
            if (
              !record ||
              questions.length !== 3 ||
              typeof record.combined_salt !== "string" ||
              typeof record.verifier_salt !== "string"
            ) {
              return new Response(JSON.stringify({ configured: false }), {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              });
            }
            // Strip verifier hashes before returning challenge to unauthenticated caller
            return new Response(
              JSON.stringify({
                configured: true,
                questions: questions.map((q) => ({
                  id: String(q.id || ""),
                  question: String(q.question || ""),
                  salt: String(q.salt || ""),
                })),
                combined_salt: record.combined_salt,
                verifier_salt: record.verifier_salt,
                created_at: record.created_at || new Date().toISOString(),
                expires_at: record.expires_at || new Date().toISOString(),
              }),
              { status: 200, headers: JSON_SECURITY_HEADERS },
            );
          }

          if (action === "security-questions-verify") {
            const clientIp = extractClientIp(request);
            const body = (await request.json().catch(() => ({}))) as {
              email?: string;
              verifiers?: string[];
              combined_verifier?: string;
            };
            const emailHash = await hashEmailIdentifier(body.email || "");
            if (
              !emailHash ||
              isSqVerifyLockedOut(`ip:${clientIp}`) ||
              isSqVerifyLockedOut(`em:${emailHash}`)
            ) {
              return new Response(
                JSON.stringify({
                  error:
                    "Too many failed security question attempts. Locked for 15 minutes for your protection.",
                }),
                { status: 429, headers: JSON_SECURITY_HEADERS },
              );
            }
            const { record } = await readLatestSecurityQuestionsRecord({ emailHash });
            const allMatch = verifyRecordAgainstSubmitted(
              record,
              body.verifiers,
              body.combined_verifier,
            );

            if (!allMatch) {
              recordSqVerifyFailure(`ip:${clientIp}`);
              recordSqVerifyFailure(`em:${emailHash}`);
              return new Response(
                JSON.stringify({
                  verified: false,
                  error: "One or more security question answers did not match.",
                }),
                { status: 403, headers: JSON_SECURITY_HEADERS },
              );
            }

            clearSqVerifyFailures(`ip:${clientIp}`);
            clearSqVerifyFailures(`em:${emailHash}`);

            return new Response(JSON.stringify({ verified: true }), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          // Unauthenticated Pre-Auth Actions for Escalated Sign-In Security Gate on /auth
          if (action === "signin-security-preflight") {
            const clientIp = extractClientIp(request);
            const body = (await request.json().catch(() => ({}))) as {
              email?: string;
              password?: string;
            };
            const cleanEmail = (body.email || "").trim().toLowerCase();
            const password = typeof body.password === "string" ? body.password : "";
            const emailHash = await hashEmailIdentifier(cleanEmail);

            if (!cleanEmail || !password || !emailHash) {
              return new Response(JSON.stringify({ error: "Email and password are required." }), {
                status: 400,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            if (
              !checkSqChallengeLimit(`si-ip:${clientIp}`) ||
              !checkSqChallengeLimit(`si-em:${emailHash}`)
            ) {
              return new Response(
                JSON.stringify({ error: "Too many sign-in attempts. Please wait a moment." }),
                { status: 429, headers: JSON_SECURITY_HEADERS },
              );
            }

            const sbUrl = getSupabaseUrl(request);
            const sbKey = getSupabaseAnonOrServiceKey(request);
            if (!sbUrl || !sbKey) {
              return new Response(
                JSON.stringify({ error: "Authentication service unavailable." }),
                {
                  status: 500,
                  headers: JSON_SECURITY_HEADERS,
                },
              );
            }

            const authClient = createClient<Database>(sbUrl, sbKey, {
              auth: { persistSession: false, autoRefreshToken: false },
              global: { fetch: opaqueKeySafeFetch },
            });
            let authData: Awaited<ReturnType<typeof authClient.auth.signInWithPassword>>["data"];
            let authErr: Awaited<ReturnType<typeof authClient.auth.signInWithPassword>>["error"];
            try {
              const res = await authClient.auth.signInWithPassword({
                email: cleanEmail,
                password,
              });
              authData = res.data;
              authErr = res.error;
            } catch (err) {
              if (isUpstreamNetworkError(err)) {
                return new Response(JSON.stringify({ error: SUPABASE_UNREACHABLE_MESSAGE }), {
                  status: 503,
                  headers: JSON_SECURITY_HEADERS,
                });
              }
              throw err;
            }
            if (authErr && isUpstreamNetworkError(authErr)) {
              return new Response(JSON.stringify({ error: SUPABASE_UNREACHABLE_MESSAGE }), {
                status: 503,
                headers: JSON_SECURITY_HEADERS,
              });
            }
            if (authErr || !authData?.user || !authData?.session) {
              return new Response(
                JSON.stringify({ error: authErr?.message || "Invalid login credentials" }),
                { status: 401, headers: JSON_SECURITY_HEADERS },
              );
            }

            const authedUser = authData.user;
            const userClient = getUserScopedClient(request, authData.session.access_token);
            const lockoutState = await readVaultLockoutState({
              userId: authedUser.id,
              emailHash,
              userMetadata: authedUser.user_metadata as Record<string, unknown> | undefined,
              b2Config,
              adminClient,
              userClient,
              request,
            });

            const nowMs = Date.now();
            const lockoutSummary = {
              isLocked: lockoutState.lockedUntil > nowMs,
              lockedUntil: lockoutState.lockedUntil,
              lockoutCount: lockoutState.lockoutCount,
              escalationStage: lockoutState.escalationStage,
              lastLockDurationMs: lockoutState.lastLockDurationMs,
            };

            if (lockoutState.requireSecurityQuestionsOnSignIn) {
              const { record: sqRecord } = await readLatestSecurityQuestionsRecord({
                userId: authedUser.id,
                emailHash,
                userScopedClient: userClient,
              });

              const rawQuestions = Array.isArray(sqRecord?.questions)
                ? (sqRecord.questions as {
                    id?: string;
                    question?: string;
                    salt?: string;
                    verifier?: string;
                  }[])
                : [];
              const hasValidSq = Boolean(
                sqRecord &&
                rawQuestions.length === 3 &&
                typeof sqRecord.combined_salt === "string" &&
                typeof sqRecord.verifier_salt === "string" &&
                typeof sqRecord.combined_verifier === "string" &&
                sqRecord.combined_verifier.length > 0 &&
                rawQuestions.every((q) => typeof q.verifier === "string" && q.verifier.length > 0),
              );

              if (hasValidSq && sqRecord) {
                // Invalidate the temporary pre-challenge session so no unused JWT stays active
                await fetch(`${sbUrl}/auth/v1/logout?scope=local`, {
                  method: "POST",
                  headers: {
                    apikey: sbKey,
                    Authorization: `Bearer ${authData.session.access_token}`,
                  },
                }).catch(() => {});
                return new Response(
                  JSON.stringify({
                    requireSecurityQuestions: true,
                    challenge: {
                      configured: true,
                      questions: rawQuestions.map((q) => ({
                        id: String(q.id || ""),
                        question: String(q.question || ""),
                        salt: String(q.salt || ""),
                      })),
                      combined_salt: sqRecord.combined_salt,
                      verifier_salt: sqRecord.verifier_salt,
                      created_at: sqRecord.created_at || new Date().toISOString(),
                      expires_at: sqRecord.expires_at || new Date().toISOString(),
                    },
                    lockout: lockoutSummary,
                  }),
                  { status: 200, headers: JSON_SECURITY_HEADERS },
                );
              }
            }

            return new Response(
              JSON.stringify({
                requireSecurityQuestions: false,
                session: authData.session,
                lockout: lockoutSummary,
              }),
              { status: 200, headers: JSON_SECURITY_HEADERS },
            );
          }

          if (action === "signin-security-verify") {
            const clientIp = extractClientIp(request);
            const body = (await request.json().catch(() => ({}))) as {
              email?: string;
              password?: string;
              verifiers?: string[];
              combined_verifier?: string;
            };
            const cleanEmail = (body.email || "").trim().toLowerCase();
            const password = typeof body.password === "string" ? body.password : "";
            const emailHash = await hashEmailIdentifier(cleanEmail);

            if (!cleanEmail || !password || !emailHash) {
              return new Response(
                JSON.stringify({ error: "Email, password, and security answers are required." }),
                { status: 400, headers: JSON_SECURITY_HEADERS },
              );
            }

            if (isSqVerifyLockedOut(`ip:${clientIp}`) || isSqVerifyLockedOut(`em:${emailHash}`)) {
              return new Response(
                JSON.stringify({
                  error:
                    "Too many failed security question attempts. Locked for 15 minutes for your protection.",
                }),
                { status: 429, headers: JSON_SECURITY_HEADERS },
              );
            }

            const sbUrl = getSupabaseUrl(request);
            const sbKey = getSupabaseAnonOrServiceKey(request);
            if (!sbUrl || !sbKey) {
              return new Response(
                JSON.stringify({ error: "Authentication service unavailable." }),
                {
                  status: 500,
                  headers: JSON_SECURITY_HEADERS,
                },
              );
            }

            const authClient = createClient<Database>(sbUrl, sbKey, {
              auth: { persistSession: false, autoRefreshToken: false },
              global: { fetch: opaqueKeySafeFetch },
            });
            let authData: Awaited<ReturnType<typeof authClient.auth.signInWithPassword>>["data"];
            let authErr: Awaited<ReturnType<typeof authClient.auth.signInWithPassword>>["error"];
            try {
              const res = await authClient.auth.signInWithPassword({
                email: cleanEmail,
                password,
              });
              authData = res.data;
              authErr = res.error;
            } catch (err) {
              if (isUpstreamNetworkError(err)) {
                return new Response(JSON.stringify({ error: SUPABASE_UNREACHABLE_MESSAGE }), {
                  status: 503,
                  headers: JSON_SECURITY_HEADERS,
                });
              }
              throw err;
            }
            if (authErr && isUpstreamNetworkError(authErr)) {
              return new Response(JSON.stringify({ error: SUPABASE_UNREACHABLE_MESSAGE }), {
                status: 503,
                headers: JSON_SECURITY_HEADERS,
              });
            }
            if (authErr || !authData?.user || !authData?.session) {
              return new Response(
                JSON.stringify({ error: authErr?.message || "Invalid login credentials" }),
                { status: 401, headers: JSON_SECURITY_HEADERS },
              );
            }

            const authedUser = authData.user;
            const userClient = getUserScopedClient(request, authData.session.access_token);
            const { record: sqRecord } = await readLatestSecurityQuestionsRecord({
              userId: authedUser.id,
              emailHash,
              userScopedClient: userClient,
            });

            const allMatch = verifyRecordAgainstSubmitted(
              sqRecord,
              body.verifiers,
              body.combined_verifier,
            );

            if (!allMatch) {
              recordSqVerifyFailure(`ip:${clientIp}`);
              recordSqVerifyFailure(`em:${emailHash}`);
              await fetch(`${sbUrl}/auth/v1/logout?scope=local`, {
                method: "POST",
                headers: {
                  apikey: sbKey,
                  Authorization: `Bearer ${authData.session.access_token}`,
                },
              }).catch(() => {});
              return new Response(
                JSON.stringify({
                  verified: false,
                  error: "One or more security question answers did not match.",
                }),
                { status: 403, headers: JSON_SECURITY_HEADERS },
              );
            }

            clearSqVerifyFailures(`ip:${clientIp}`);
            clearSqVerifyFailures(`em:${emailHash}`);

            const nowMs = Date.now();
            const lockoutState = await readVaultLockoutState({
              userId: authedUser.id,
              emailHash,
              userMetadata: authedUser.user_metadata as Record<string, unknown> | undefined,
              b2Config,
              adminClient,
              userClient,
              request,
            });

            lockoutState.sqSignInVerifiedAt = nowMs;
            await saveVaultLockoutState({
              state: lockoutState,
              userId: authedUser.id,
              emailHash,
              b2Config,
              adminClient,
              userClient,
              request,
              updateMetadata: (patch) =>
                updateLiveSupabaseAuthUserMetadata(request, authData.session.access_token, patch),
            });

            return new Response(
              JSON.stringify({
                verified: true,
                session: authData.session,
                lockout: {
                  isLocked: lockoutState.lockedUntil > nowMs,
                  lockedUntil: lockoutState.lockedUntil,
                  lockoutCount: lockoutState.lockoutCount,
                  escalationStage: lockoutState.escalationStage,
                  lastLockDurationMs: lockoutState.lastLockDurationMs,
                },
              }),
              { status: 200, headers: JSON_SECURITY_HEADERS },
            );
          }

          const authResult = await authenticateStorageRequest(request, adminClient);
          if (!authResult.ok) {
            return new Response(
              JSON.stringify({
                error: authResult.error || "Unauthorized: valid session token required",
                code: authResult.code,
              }),
              {
                status: authResult.status,
                headers: {
                  ...JSON_SECURITY_HEADERS,
                  "X-PV-Session-Error": authResult.code,
                },
              },
            );
          }
          const user = authResult.user;
          const authSession = authResult.session;

          if (action === "session-revoke") {
            let scope: "current" | "all" = "current";
            try {
              const parsed = (await request.json()) as { scope?: string };
              if (parsed?.scope === "all") scope = "all";
            } catch {
              // default to current session
            }
            if (scope === "all") {
              revokeAllUserSessions(user.id);
              for (const [k, v] of verifiedUserProfileCache) {
                if (v.user.id === user.id) verifiedUserProfileCache.delete(k);
              }
            } else {
              revokeTokenHash(authSession.tokenHash);
              revokeSessionKey(authSession.sessionKey);
              verifiedUserProfileCache.delete(authSession.tokenHash);
            }
            securityPanelChallenges.delete(user.id);
            return new Response(JSON.stringify({ ok: true, revoked: scope }), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          if (!checkStorageRateLimit(user.id)) {
            return new Response(
              JSON.stringify({ error: "Too many storage requests. Please slow down." }),
              {
                status: 429,
                headers: { ...JSON_SECURITY_HEADERS, "Retry-After": "15" },
              },
            );
          }

          if (action === "security-questions-verify-authed") {
            if (isSqVerifyLockedOut(`usr:${user.id}`)) {
              return new Response(
                JSON.stringify({
                  error:
                    "Too many failed security question attempts. Locked for 15 minutes for your protection.",
                }),
                { status: 429, headers: JSON_SECURITY_HEADERS },
              );
            }
            const body = (await request.json().catch(() => ({}))) as {
              verifiers?: string[];
              combined_verifier?: string;
            };
            const userClient = bearerToken ? getUserScopedClient(request, bearerToken) : null;
            const emailHashForVerify = user.email ? await hashEmailIdentifier(user.email) : "";
            const { record } = await readLatestSecurityQuestionsRecord({
              userId: user.id,
              emailHash: emailHashForVerify,
              userScopedClient: userClient,
            });
            const allMatch = verifyRecordAgainstSubmitted(
              record,
              body.verifiers,
              body.combined_verifier,
            );
            if (!allMatch) {
              recordSqVerifyFailure(`usr:${user.id}`);
              return new Response(
                JSON.stringify({
                  verified: false,
                  error: "One or more security question answers did not match.",
                }),
                { status: 403, headers: JSON_SECURITY_HEADERS },
              );
            }
            clearSqVerifyFailures(`usr:${user.id}`);

            const emailHash = user.email ? await hashEmailIdentifier(user.email) : "";
            const lockoutState = await readVaultLockoutState({
              userId: user.id,
              emailHash,
              userMetadata: user.user_metadata as Record<string, unknown> | undefined,
              b2Config,
              adminClient,
              userClient,
              request,
            });
            if (lockoutState.requireSecurityQuestionsOnSignIn) {
              lockoutState.sqSignInVerifiedAt = Date.now();
              await saveVaultLockoutState({
                state: lockoutState,
                userId: user.id,
                emailHash,
                b2Config,
                adminClient,
                userClient,
                request,
                updateMetadata: (patch) =>
                  updateLiveSupabaseAuthUserMetadata(request, bearerToken, patch),
              });
            }

            return new Response(JSON.stringify({ verified: true }), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          if (action === "vault-lockout-status") {
            const emailHash = user.email ? await hashEmailIdentifier(user.email) : "";
            const userClient = bearerToken ? getUserScopedClient(request, bearerToken) : null;
            const lockoutState = await readVaultLockoutState({
              userId: user.id,
              emailHash,
              userMetadata: user.user_metadata as Record<string, unknown> | undefined,
              b2Config,
              adminClient,
              userClient,
              request,
            });
            let hasSq = false;
            if (lockoutState.requireSecurityQuestionsOnSignIn) {
              const latestSq = await readLatestSecurityQuestionsRecord({
                userId: user.id,
                emailHash,
                userScopedClient: userClient,
              });
              const sqRecord = latestSq.record;
              hasSq = Boolean(
                sqRecord &&
                Array.isArray(sqRecord.questions) &&
                sqRecord.questions.length === 3 &&
                typeof sqRecord.combined_verifier === "string" &&
                sqRecord.combined_verifier.length > 0,
              );
            }
            return new Response(JSON.stringify(toClientLockoutStatus(lockoutState, hasSq)), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          if (action === "vault-unlock-failed") {
            const body = (await request.json().catch(() => ({}))) as {
              clientFailedAttempts?: number;
              clientEscalationStage?: number;
              clientLockoutCount?: number;
            };
            const nowMs = Date.now();
            const emailHash = user.email ? await hashEmailIdentifier(user.email) : "";
            const userClient = bearerToken ? getUserScopedClient(request, bearerToken) : null;

            const [state, latestSq] = await Promise.all([
              readVaultLockoutState({
                userId: user.id,
                emailHash,
                userMetadata: user.user_metadata as Record<string, unknown> | undefined,
                b2Config,
                adminClient,
                userClient,
                request,
              }),
              readLatestSecurityQuestionsRecord({
                userId: user.id,
                emailHash,
                userScopedClient: userClient,
              }),
            ]);
            const sqRecord = latestSq.record;
            const hasSq = Boolean(
              sqRecord &&
              Array.isArray(sqRecord.questions) &&
              sqRecord.questions.length === 3 &&
              typeof sqRecord.combined_verifier === "string" &&
              sqRecord.combined_verifier.length > 0,
            );

            if (state.lockedUntil > nowMs) {
              return new Response(
                JSON.stringify({
                  ...toClientLockoutStatus(state, hasSq, nowMs),
                  action: "locked",
                  reason: "vault_locked",
                  emailSent: false,
                }),
                { status: 423, headers: JSON_SECURITY_HEADERS },
              );
            }

            // Reconcile any offline attempts recorded by the client before reconnecting
            const clientFailed = Math.max(0, Number(body.clientFailedAttempts) || 0);
            if (clientFailed > state.failedAttempts && state.escalationStage === 0) {
              state.failedAttempts = Math.min(INITIAL_MAX_PASSPHRASE_ATTEMPTS - 1, clientFailed);
            }

            state.failedAttempts += 1;
            state.lastFailedAt = nowMs;

            let actionResult: "warn" | "sign_out" | "lock_and_sign_out" = "warn";
            let reason: "wrong_passphrase" | "too_many_attempts" | "vault_locked" =
              "wrong_passphrase";
            let emailSent = false;
            let emailMethod: string = "none";

            if (state.escalationStage === 0) {
              if (state.failedAttempts >= INITIAL_MAX_PASSPHRASE_ATTEMPTS) {
                state.escalationStage = 1;
                state.requireSecurityQuestionsOnSignIn = true;
                state.lastEscalatedAt = nowMs;
                state.sqSignInVerifiedAt = 0;
                actionResult = "sign_out";
                reason = "too_many_attempts";
              }
            } else {
              // User already signed out once, signed back in, and entered wrong passphrase again:
              // Sign them out again, lock the vault for 1 hour (doubling on subsequent failed attempts), and email them.
              state.lockoutCount += 1;
              state.escalationStage += 1;
              const lockDurationMs = computeVaultLockoutDurationMs(state.lockoutCount);
              state.lockedUntil = nowMs + lockDurationMs;
              state.lastLockDurationMs = lockDurationMs;
              state.requireSecurityQuestionsOnSignIn = true;
              state.lastEscalatedAt = nowMs;
              state.sqSignInVerifiedAt = 0;
              actionResult = "lock_and_sign_out";
              reason = "vault_locked";

              if (user.email) {
                const dispatch = await sendVaultLockoutEmail({
                  request,
                  toEmail: user.email,
                  lockDurationMs,
                  lockedUntil: state.lockedUntil,
                  lockoutCount: state.lockoutCount,
                  supabaseUrl: getSupabaseUrl(request),
                  supabaseAnonKey: getSupabaseAnonOrServiceKey(request),
                });
                emailSent = dispatch.sent;
                emailMethod = dispatch.method;
                if (dispatch.sent) {
                  state.lastEmailSentAt = nowMs;
                }
              }
            }

            const savedState = await saveVaultLockoutState({
              state,
              userId: user.id,
              emailHash,
              b2Config,
              adminClient,
              userClient,
              request,
              updateMetadata: (patch) =>
                updateLiveSupabaseAuthUserMetadata(request, bearerToken, patch),
            });

            if (actionResult !== "warn") {
              // Enforce forced sign-out server-side so a stolen token cannot ignore the client sign_out directive
              revokeTokenHash(authSession.tokenHash);
              revokeSessionKey(authSession.sessionKey);
              verifiedUserProfileCache.delete(authSession.tokenHash);
              securityPanelChallenges.delete(user.id);
            }

            return new Response(
              JSON.stringify({
                ...toClientLockoutStatus(savedState, hasSq, nowMs),
                action: actionResult,
                reason,
                emailSent,
                emailMethod,
              }),
              { status: 200, headers: JSON_SECURITY_HEADERS },
            );
          }

          if (action === "vault-unlock-succeeded") {
            const body = (await request.json().catch(() => ({}))) as { verifier?: string };
            const nowMs = Date.now();
            const emailHash = user.email ? await hashEmailIdentifier(user.email) : "";
            const userClient = bearerToken ? getUserScopedClient(request, bearerToken) : null;

            const state = await readVaultLockoutState({
              userId: user.id,
              emailHash,
              userMetadata: user.user_metadata as Record<string, unknown> | undefined,
              b2Config,
              adminClient,
              userClient,
              request,
            });

            if (state.lockedUntil > nowMs) {
              return new Response(
                JSON.stringify({
                  error: `Your vault is locked. Try again in ${formatLockoutCountdown(state.lockedUntil - nowMs)}.`,
                  lockedUntil: state.lockedUntil,
                }),
                { status: 423, headers: JSON_SECURITY_HEADERS },
              );
            }

            // If a verifier is stored server-side, verify the submitted verifier matches before clearing lockout
            if (state.escalationStage > 0 || state.failedAttempts > 0) {
              let storedVerifier = "";
              if (userClient) {
                const { data: vk } = await userClient
                  .from("vault_keys")
                  .select("verifier")
                  .eq("user_id", user.id)
                  .maybeSingle();
                if (vk?.verifier) storedVerifier = vk.verifier;
              }
              if (!storedVerifier && b2Config) {
                const metaObj = await b2GetStorageObject(
                  b2Config,
                  "media",
                  `${user.id}/vault-meta.bin`,
                ).catch(() => null);
                if (metaObj) {
                  try {
                    const parsedMeta = JSON.parse(new TextDecoder().decode(metaObj.buffer)) as {
                      verifier?: string;
                    };
                    if (parsedMeta?.verifier) storedVerifier = parsedMeta.verifier;
                  } catch {
                    // ignore
                  }
                }
              }
              if (!storedVerifier && state.escalationStage > 0) {
                return new Response(
                  JSON.stringify({ error: "Unable to verify vault unlock credentials" }),
                  {
                    status: 403,
                    headers: JSON_SECURITY_HEADERS,
                  },
                );
              }
              if (
                storedVerifier &&
                (!body.verifier || !constantTimeEq(body.verifier, storedVerifier))
              ) {
                return new Response(JSON.stringify({ error: "Invalid vault verifier" }), {
                  status: 403,
                  headers: JSON_SECURITY_HEADERS,
                });
              }
            }

            if (
              state.failedAttempts === 0 &&
              state.escalationStage === 0 &&
              !state.requireSecurityQuestionsOnSignIn &&
              state.lockedUntil <= nowMs
            ) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  ...toClientLockoutStatus(state, false, nowMs),
                }),
                { status: 200, headers: JSON_SECURITY_HEADERS },
              );
            }

            const cleared = createEmptyLockoutState(user.id, emailHash);
            const saved = await saveVaultLockoutState({
              state: cleared,
              userId: user.id,
              emailHash,
              b2Config,
              adminClient,
              userClient,
              request,
              updateMetadata: (patch) =>
                updateLiveSupabaseAuthUserMetadata(request, bearerToken, patch),
            });

            return new Response(
              JSON.stringify({
                ok: true,
                ...toClientLockoutStatus(saved, false, nowMs),
              }),
              { status: 200, headers: JSON_SECURITY_HEADERS },
            );
          }

          const verifyFreshEmailLinkProof = async (
            challenge: SecurityPanelChallenge | null,
            claims: ParsedJwtClaims,
            nowMs: number,
          ): Promise<{ verified: boolean; liveSignInStr?: string; liveUpdatedAt?: string }> => {
            // 1. Check live Supabase JWT `amr` claim for a fresh email OTP / magiclink / recovery sign-in
            if (Array.isArray(claims.amr)) {
              for (const entry of claims.amr) {
                const method = typeof entry?.method === "string" ? entry.method.toLowerCase() : "";
                const tsMs = typeof entry?.timestamp === "number" ? entry.timestamp * 1000 : 0;
                if (
                  (method === "otp" || method === "magiclink" || method === "recovery") &&
                  tsMs > 0 &&
                  nowMs - tsMs < 15 * 60_000 &&
                  (!challenge || tsMs >= challenge.startedAt - 60_000)
                ) {
                  return { verified: true };
                }
              }
            }

            // 2. Fallback: verify live Supabase auth user record shows a fresh email-link sign-in
            const liveUser = await fetchLiveSupabaseAuthUser(request, bearerToken);
            if (!liveUser) return { verified: false };

            const liveSignInStr = liveUser.last_sign_in_at || "";
            const liveSignInMs = Date.parse(liveSignInStr) || 0;
            const confirmSentMs = Date.parse(liveUser.confirmation_sent_at || "") || 0;
            const recoverySentMs = Date.parse(liveUser.recovery_sent_at || "") || 0;
            const latestEmailSentMs = Math.max(confirmSentMs, recoverySentMs);

            if (challenge && nowMs - challenge.startedAt < 30 * 60_000) {
              if (
                liveSignInStr &&
                liveSignInStr !== challenge.baselineLastSignInAt &&
                liveSignInMs >= challenge.startedAt - 60_000
              ) {
                return {
                  verified: true,
                  liveSignInStr,
                  liveUpdatedAt: liveUser.updated_at || "",
                };
              }
            }

            if (
              latestEmailSentMs > 0 &&
              nowMs - latestEmailSentMs < 20 * 60_000 &&
              liveSignInMs >= latestEmailSentMs - 1000
            ) {
              return {
                verified: true,
                liveSignInStr,
                liveUpdatedAt: liveUser.updated_at || "",
              };
            }

            return { verified: false };
          };

          const hasVerifiedSecurityPanelSession = async (nowMs: number): Promise<boolean> => {
            let challenge = securityPanelChallenges.get(user.id) || null;
            if (!challenge && b2Config) {
              const stored = await readSecurityQuestionsBlob(
                `_security_panel_challenge/${user.id}.bin`,
              );
              if (stored && typeof stored.userId === "string" && stored.userId === user.id) {
                challenge = {
                  userId: user.id,
                  startedAt: Number(stored.startedAt) || 0,
                  baselineLastSignInAt: String(stored.baselineLastSignInAt || ""),
                  baselineUpdatedAt: String(stored.baselineUpdatedAt || ""),
                  verifiedAt: Number(stored.verifiedAt) || 0,
                };
                setSecurityPanelChallenge(user.id, challenge);
              }
            }
            if (
              challenge &&
              challenge.verifiedAt > 0 &&
              nowMs - challenge.verifiedAt < 15 * 60_000
            ) {
              return true;
            }
            const proof = await verifyFreshEmailLinkProof(challenge, authSession.claims, nowMs);
            if (proof.verified) {
              const updated: SecurityPanelChallenge = {
                userId: user.id,
                startedAt: challenge?.startedAt || nowMs,
                baselineLastSignInAt:
                  proof.liveSignInStr ||
                  challenge?.baselineLastSignInAt ||
                  user.last_sign_in_at ||
                  "",
                baselineUpdatedAt:
                  proof.liveUpdatedAt || challenge?.baselineUpdatedAt || user.updated_at || "",
                verifiedAt: nowMs,
              };
              setSecurityPanelChallenge(user.id, updated);
              if (b2Config) {
                await writeSecurityQuestionsBlob(
                  `_security_panel_challenge/${user.id}.bin`,
                  updated as unknown as Record<string, unknown>,
                ).catch(() => {});
              }
              return true;
            }
            return false;
          };

          if (action === "security-questions-save") {
            const rawText = await request.text().catch(() => "");
            if (!rawText || rawText.length > 16_384) {
              return new Response(
                JSON.stringify({ error: "Security questions payload exceeds size limit" }),
                { status: 413, headers: JSON_SECURITY_HEADERS },
              );
            }
            const payload = ((): Record<string, unknown> | null => {
              try {
                return JSON.parse(rawText) as Record<string, unknown>;
              } catch {
                return null;
              }
            })();

            const isValidB64Token = (v: unknown, minLen = 16, maxLen = 128): v is string =>
              typeof v === "string" &&
              v.length >= minLen &&
              v.length <= maxLen &&
              /^[A-Za-z0-9+/=_-]+$/.test(v);

            if (
              !payload ||
              !Array.isArray(payload.questions) ||
              payload.questions.length !== 3 ||
              !isValidB64Token(payload.combined_salt, 16, 128) ||
              !isValidB64Token(payload.verifier_salt, 16, 128) ||
              !isValidB64Token(payload.combined_verifier, 32, 128)
            ) {
              return new Response(JSON.stringify({ error: "Invalid security questions payload" }), {
                status: 400,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            const seenIds = new Set<string>();
            const cleanQuestions: {
              id: string;
              question: string;
              salt: string;
              verifier: string;
            }[] = [];

            for (const item of payload.questions as Record<string, unknown>[]) {
              const qId = typeof item?.id === "string" ? item.id.trim() : "";
              const qText = typeof item?.question === "string" ? item.question.trim() : "";
              if (
                !/^sq_[123]_[a-z0-9_]{2,32}$/.test(qId) ||
                seenIds.has(qId) ||
                qText.length < 10 ||
                qText.length > 300 ||
                !isValidB64Token(item?.salt, 16, 128) ||
                !isValidB64Token(item?.verifier, 32, 128)
              ) {
                return new Response(
                  JSON.stringify({ error: "Invalid security question item format" }),
                  { status: 400, headers: JSON_SECURITY_HEADERS },
                );
              }
              seenIds.add(qId);
              cleanQuestions.push({
                id: qId,
                question: qText,
                salt: item.salt,
                verifier: item.verifier,
              });
            }

            const nowMs = Date.now();
            const sixMonthsMs = 180 * 24 * 60 * 60 * 1000;
            const emailHash = user.email ? await hashEmailIdentifier(user.email) : "";
            const userClient = bearerToken ? getUserScopedClient(request, bearerToken) : null;

            // Replacing already-configured security questions requires fresh Security Panel verification
            const existingSq = await readLatestSecurityQuestionsRecord({
              userId: user.id,
              emailHash,
              userScopedClient: userClient,
            });
            const hasExistingSq = Boolean(
              existingSq.record &&
              Array.isArray(existingSq.record.questions) &&
              existingSq.record.questions.length === 3 &&
              typeof existingSq.record.combined_verifier === "string" &&
              existingSq.record.combined_verifier.length > 0,
            );
            if (hasExistingSq && !(await hasVerifiedSecurityPanelSession(nowMs))) {
              return new Response(
                JSON.stringify({
                  error:
                    "Fresh email verification in the Security Panel is required to change existing security questions.",
                }),
                { status: 403, headers: JSON_SECURITY_HEADERS },
              );
            }

            verifiedUserProfileCache.delete(authSession.tokenHash);
            const createdAtIso = new Date(nowMs).toISOString();
            const expiresAtIso = new Date(nowMs + sixMonthsMs).toISOString();
            const sanitizedPayload: Record<string, unknown> = {
              version: 1,
              user_id: user.id,
              email_hash: emailHash,
              questions: cleanQuestions,
              combined_salt: payload.combined_salt,
              verifier_salt: payload.verifier_salt,
              combined_verifier: payload.combined_verifier,
              questions_recovery_envelope: null,
              created_at: createdAtIso,
              updated_at: createdAtIso,
              expires_at: expiresAtIso,
            };
            sanitizedPayload._server_sig = await signServerIntegrityRecord(
              "security-questions",
              canonicalizeSqRecord(sanitizedPayload),
              request,
            );

            const safeMetaRecord = {
              version: 1,
              user_id: user.id,
              questions: cleanQuestions.map((q) => ({
                id: q.id,
                question: q.question,
                salt: q.salt,
                verifier: "",
              })),
              combined_salt: payload.combined_salt,
              verifier_salt: payload.verifier_salt,
              combined_verifier: "",
              created_at: createdAtIso,
              updated_at: createdAtIso,
              expires_at: expiresAtIso,
            };

            await Promise.all([
              writeSecurityQuestionsBlob(
                `${user.id}/security-questions.bin`,
                sanitizedPayload,
                userClient,
              ),
              emailHash
                ? writeSecurityQuestionsBlob(
                    `_security_questions/${emailHash}.bin`,
                    sanitizedPayload,
                    userClient,
                  )
                : Promise.resolve(),
              updateLiveSupabaseAuthUserMetadata(request, bearerToken, {
                papervault_sq_onboarded: true,
                papervault_sq_v1: safeMetaRecord,
              }),
            ]);

            return new Response(
              JSON.stringify({
                ok: true,
                created_at: sanitizedPayload.created_at,
                updated_at: sanitizedPayload.updated_at,
                expires_at: sanitizedPayload.expires_at,
              }),
              {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              },
            );
          }

          if (action === "security-questions-delete") {
            const nowMs = Date.now();
            if (!(await hasVerifiedSecurityPanelSession(nowMs))) {
              return new Response(
                JSON.stringify({
                  error:
                    "Fresh email verification in the Security Panel is required to remove security questions.",
                }),
                { status: 403, headers: JSON_SECURITY_HEADERS },
              );
            }
            const nowIso = new Date(nowMs).toISOString();
            const emailHash = user.email ? await hashEmailIdentifier(user.email) : "";
            const userClient = bearerToken ? getUserScopedClient(request, bearerToken) : null;
            verifiedUserProfileCache.delete(authSession.tokenHash);

            const tombstonePayload: Record<string, unknown> = {
              version: 1,
              user_id: user.id,
              email_hash: emailHash,
              deleted: true,
              deleted_at: nowIso,
              updated_at: nowIso,
            };
            tombstonePayload._server_sig = await signServerIntegrityRecord(
              "security-questions",
              canonicalizeSqRecord(tombstonePayload),
              request,
            );

            await Promise.all([
              writeSecurityQuestionsBlob(
                `${user.id}/security-questions.bin`,
                tombstonePayload,
                userClient,
              ),
              emailHash
                ? writeSecurityQuestionsBlob(
                    `_security_questions/${emailHash}.bin`,
                    tombstonePayload,
                    userClient,
                  )
                : Promise.resolve(),
              updateLiveSupabaseAuthUserMetadata(request, bearerToken, {
                papervault_sq_onboarded: true,
                papervault_sq_v1: null,
              }),
            ]);

            return new Response(JSON.stringify({ ok: true, deleted_at: nowIso }), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          if (action === "security-questions-get") {
            const emailHash = user.email ? await hashEmailIdentifier(user.email) : "";
            const userClient = bearerToken ? getUserScopedClient(request, bearerToken) : null;
            const { record: resolvedRecord, isDeleted } = await readLatestSecurityQuestionsRecord({
              userId: user.id,
              emailHash,
              userScopedClient: userClient,
            });
            let record = resolvedRecord;
            if (!record && !isDeleted) {
              const liveUser = await fetchLiveSupabaseAuthUser(request, bearerToken);
              const liveMetaSq =
                liveUser?.user_metadata?.papervault_sq_v1 ??
                (user.user_metadata as Record<string, unknown> | undefined)?.papervault_sq_v1;
              if (liveMetaSq && typeof liveMetaSq === "object") {
                record = liveMetaSq as Record<string, unknown>;
              }
            }
            const rawQuestions = Array.isArray(record?.questions)
              ? (record.questions as { id?: string; question?: string; salt?: string }[])
              : [];
            if (!record || rawQuestions.length !== 3) {
              return new Response(JSON.stringify({ configured: false }), {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              });
            }
            // Strip verifier and combined_verifier hashes so they never leave the server
            const safeClientRecord = {
              version: 1,
              user_id: user.id,
              questions: rawQuestions.map((q) => ({
                id: String(q.id || ""),
                question: String(q.question || ""),
                salt: String(q.salt || ""),
                verifier: "",
              })),
              combined_salt: String(record.combined_salt || ""),
              verifier_salt: String(record.verifier_salt || ""),
              combined_verifier: "",
              created_at: String(record.created_at || new Date().toISOString()),
              updated_at: String(
                record.updated_at || record.created_at || new Date().toISOString(),
              ),
              expires_at: String(record.expires_at || new Date().toISOString()),
            };
            return new Response(JSON.stringify({ configured: true, record: safeClientRecord }), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          if (action === "security-panel-challenge-start") {
            const liveUser = await fetchLiveSupabaseAuthUser(request, bearerToken);
            const nowMs = Date.now();
            const challenge: SecurityPanelChallenge = {
              userId: user.id,
              startedAt: nowMs,
              baselineLastSignInAt: liveUser?.last_sign_in_at || user.last_sign_in_at || "",
              baselineUpdatedAt: liveUser?.updated_at || user.updated_at || "",
              verifiedAt: 0,
            };
            setSecurityPanelChallenge(user.id, challenge);
            if (b2Config) {
              await writeSecurityQuestionsBlob(
                `_security_panel_challenge/${user.id}.bin`,
                challenge as unknown as Record<string, unknown>,
              ).catch(() => {});
            }
            return new Response(JSON.stringify({ ok: true, startedAt: nowMs }), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          if (action === "security-panel-challenge-complete") {
            const nowMs = Date.now();
            let existing = securityPanelChallenges.get(user.id) || null;
            if (!existing && b2Config) {
              const stored = await readSecurityQuestionsBlob(
                `_security_panel_challenge/${user.id}.bin`,
              );
              if (stored && typeof stored.userId === "string" && stored.userId === user.id) {
                existing = {
                  userId: user.id,
                  startedAt: Number(stored.startedAt) || 0,
                  baselineLastSignInAt: String(stored.baselineLastSignInAt || ""),
                  baselineUpdatedAt: String(stored.baselineUpdatedAt || ""),
                  verifiedAt: Number(stored.verifiedAt) || 0,
                };
              }
            }

            const proof = await verifyFreshEmailLinkProof(existing, authSession.claims, nowMs);
            if (!proof.verified) {
              return new Response(
                JSON.stringify({
                  verified: false,
                  error: "Fresh email confirmation link verification is required.",
                }),
                {
                  status: 403,
                  headers: JSON_SECURITY_HEADERS,
                },
              );
            }

            const updated: SecurityPanelChallenge = {
              userId: user.id,
              startedAt: existing?.startedAt || nowMs,
              baselineLastSignInAt:
                proof.liveSignInStr || existing?.baselineLastSignInAt || user.last_sign_in_at || "",
              baselineUpdatedAt:
                proof.liveUpdatedAt || existing?.baselineUpdatedAt || user.updated_at || "",
              verifiedAt: nowMs,
            };
            setSecurityPanelChallenge(user.id, updated);
            if (b2Config) {
              await writeSecurityQuestionsBlob(
                `_security_panel_challenge/${user.id}.bin`,
                updated as unknown as Record<string, unknown>,
              ).catch(() => {});
            }
            return new Response(JSON.stringify({ verified: true }), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          if (action === "security-panel-challenge-status") {
            const verified = await hasVerifiedSecurityPanelSession(Date.now());
            return new Response(JSON.stringify({ verified }), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          // ==================================================================
          // A. Backblaze B2 Status & Full Migration of Existing Supabase Data
          // ==================================================================
          if (action === "b2-migrate") {
            if (!b2Config) {
              return new Response(
                JSON.stringify({
                  configured: false,
                  message:
                    "Backblaze B2 keys not configured yet. Add B2_BUCKET_NAME, B2_ENDPOINT, B2_KEY_ID, and B2_APPLICATION_KEY.",
                }),
                { status: 200, headers: JSON_SECURITY_HEADERS },
              );
            }

            let syncedRowsCount = 0;
            let migratedFilesCount = 0;
            const mediaPathsToMigrate = new Set<string>([
              `${user.id}/vault-trackers.bin`,
              `${user.id}/gallery-folders.bin`,
            ]);
            const galleryPathsToMigrate = new Set<string>();

            for (const table of B2_SYNCED_TABLES) {
              const storeScope = isB2CommunityTable(table) ? B2_COMMUNITY_SCOPE : user.id;
              let expiredIdsForTable: string[] = [];
              let diaryRowsForPublicSync: Record<string, unknown>[] | null = null;
              let diaryDeletedIdsForPublicSync: Record<string, string> = {};

              await withUserTableLock(storeScope, table, async () => {
                const [b2Doc, sbRes] = await Promise.all([
                  b2GetTableStore(b2Config, storeScope, table).catch(() => null),
                  fetchUserRowsFromSupabase(request, bearerToken, user.id, table),
                ]);
                const sbRows = sbRes.rows;
                const { mergedDoc, needsB2Save, expiredSessionIds } = mergeB2AndSupabaseRows(
                  storeScope,
                  table,
                  b2Doc,
                  sbRows,
                );
                expiredIdsForTable = expiredSessionIds;
                if (needsB2Save) {
                  await b2SaveTableStore(b2Config, mergedDoc);
                }
                if (table === "diary_entries") {
                  diaryRowsForPublicSync = mergedDoc.rows;
                  diaryDeletedIdsForPublicSync = mergedDoc.deletedIds;
                }
                syncedRowsCount += mergedDoc.rows.length;

                for (const r of mergedDoc.rows) {
                  if (table === "gallery_images" && typeof r.storage_path === "string") {
                    galleryPathsToMigrate.add(r.storage_path);
                  } else if (table === "diary_entries" && typeof r.image_path === "string") {
                    mediaPathsToMigrate.add(r.image_path);
                  } else if (table === "notes" && typeof r.image_url === "string") {
                    mediaPathsToMigrate.add(r.image_url);
                  } else if (
                    table === "blog_posts" &&
                    r.user_id === user.id &&
                    typeof r.image_url === "string"
                  ) {
                    mediaPathsToMigrate.add(r.image_url);
                  }
                }
              });
              if (table === "diary_entries" && diaryRowsForPublicSync) {
                await syncPublicDiaryEntriesToCommunityStore(
                  b2Config,
                  user.id,
                  diaryRowsForPublicSync,
                  diaryDeletedIdsForPublicSync,
                );
              }
              if (table === "chat_sessions" && expiredIdsForTable.length > 0) {
                await purgeChatSessionsAndMessages(
                  request,
                  bearerToken,
                  user.id,
                  b2Config,
                  expiredIdsForTable,
                );
              }
            }

            // Migrate any existing gallery/media files from Supabase Storage to Backblaze B2
            const migrateBucketPaths = async (
              targetBucket: "gallery" | "media",
              pathsSet: Set<string>,
            ) => {
              for (const rawP of pathsSet) {
                const safeP = normalizeStoragePath(rawP);
                if (!safeP || !isAllowedStoragePath(user, targetBucket, safeP, true)) continue;
                try {
                  const existsInB2 = await b2HeadStorageObject(b2Config, targetBucket, safeP);
                  if (existsInB2) continue;
                  const { data: sbBlob, error: sbErr } = await adminClient.storage
                    .from(targetBucket)
                    .download(safeP);
                  if (!sbErr && sbBlob) {
                    const buf = await sbBlob.arrayBuffer();
                    await b2PutStorageObject(
                      b2Config,
                      targetBucket,
                      safeP,
                      buf,
                      sbBlob.type || "application/octet-stream",
                    );
                    migratedFilesCount++;
                  }
                } catch {
                  // ignore individual file errors
                }
              }
            };

            await Promise.all([
              migrateBucketPaths("gallery", galleryPathsToMigrate),
              migrateBucketPaths("media", mediaPathsToMigrate),
            ]);

            return new Response(
              JSON.stringify({
                configured: true,
                syncedRowsCount,
                migratedFilesCount,
              }),
              { status: 200, headers: JSON_SECURITY_HEADERS },
            );
          }

          // ==================================================================
          // B. Encrypted Database Table Read (Diary, Notes, Folders, Gallery, Chats, Blogs)
          // ==================================================================
          if (action === "db-query") {
            const table = url.searchParams.get("table") || "";
            if (!isB2SyncedTable(table)) {
              return new Response(JSON.stringify({ error: "Unsupported B2 table" }), {
                status: 400,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            // Special handling for the anonymous Public Diary Feed (is_public=true & user_id != user.id)
            if (table === "diary_entries" && url.searchParams.get("publicFeed") === "1") {
              let sbPubRows: Record<string, unknown>[] = [];
              let sbPubOk = false;
              try {
                const userClient = getUserScopedClient(request, bearerToken);
                const { data, error } = await userClient
                  .from("diary_entries")
                  .select("*")
                  .eq("is_public", true)
                  .neq("user_id", user.id)
                  .order("created_at", { ascending: false })
                  .limit(100);
                if (!error) {
                  sbPubRows = (data ?? []) as unknown as Record<string, unknown>[];
                  sbPubOk = true;
                }
              } catch {
                sbPubRows = [];
                sbPubOk = false;
              }

              if (!b2Config) {
                if (!sbPubOk) {
                  return new Response(JSON.stringify({ error: "Database query failed" }), {
                    status: 502,
                    headers: JSON_SECURITY_HEADERS,
                  });
                }
                const anonymized = sbPubRows
                  .filter((r) => r.is_public === true && !r.iv && r.user_id !== user.id)
                  .map((r) => sanitizeAnonymousDiaryRow(r));
                return new Response(JSON.stringify(anonymized), {
                  status: 200,
                  headers: JSON_SECURITY_HEADERS,
                });
              }

              const pubMerged = await withUserTableLock(
                B2_COMMUNITY_SCOPE,
                "public_diary_entries",
                async () => {
                  const b2Doc = await b2GetTableStore(
                    b2Config,
                    B2_COMMUNITY_SCOPE,
                    "public_diary_entries",
                  ).catch(() => null);
                  if (!b2Doc && !sbPubOk) {
                    return null;
                  }
                  const { mergedDoc, needsB2Save } = mergeB2AndSupabaseRows(
                    B2_COMMUNITY_SCOPE,
                    "public_diary_entries",
                    b2Doc,
                    sbPubRows,
                  );
                  if (needsB2Save) {
                    await b2SaveTableStore(b2Config, mergedDoc).catch(() => {});
                  }
                  return mergedDoc.rows;
                },
              );

              if (pubMerged === null) {
                return new Response(JSON.stringify({ error: "Database query failed" }), {
                  status: 502,
                  headers: JSON_SECURITY_HEADERS,
                });
              }

              const anonymized = pubMerged
                .filter((r) => r.is_public === true && !r.iv && r.user_id !== user.id)
                .map((r) => sanitizeAnonymousDiaryRow(r));

              return new Response(JSON.stringify(anonymized), {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            const storeScope = isB2CommunityTable(table) ? B2_COMMUNITY_SCOPE : user.id;
            const sbResult = await fetchUserRowsFromSupabase(request, bearerToken, user.id, table);
            const sbRows = sbResult.rows;

            if (!b2Config) {
              if (!sbResult.ok) {
                return new Response(JSON.stringify({ error: "Database query failed" }), {
                  status: 502,
                  headers: JSON_SECURITY_HEADERS,
                });
              }
              if (table === "chat_sessions") {
                const nowMs = Date.now();
                const expiredIds: string[] = [];
                const activeRows = sbRows.filter((r) => {
                  if (isChatSessionExpired(r, nowMs)) {
                    if (typeof r.id === "string") expiredIds.push(r.id);
                    return false;
                  }
                  return true;
                });
                if (expiredIds.length > 0) {
                  void purgeChatSessionsAndMessages(
                    request,
                    bearerToken,
                    user.id,
                    null,
                    expiredIds,
                  );
                }
                return new Response(JSON.stringify(activeRows), {
                  status: 200,
                  headers: JSON_SECURITY_HEADERS,
                });
              }
              return new Response(JSON.stringify(sbRows), {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            let expiredToPurge: string[] = [];
            let diaryDeletedIds: Record<string, string> = {};
            const mergedRows = await withUserTableLock(storeScope, table, async () => {
              const b2Doc = await b2GetTableStore(b2Config, storeScope, table).catch(() => null);
              if (!b2Doc && !sbResult.ok) {
                return null;
              }
              const { mergedDoc, needsB2Save, expiredSessionIds } = mergeB2AndSupabaseRows(
                storeScope,
                table,
                b2Doc,
                sbRows,
              );
              expiredToPurge = expiredSessionIds;
              diaryDeletedIds = mergedDoc.deletedIds;
              if (needsB2Save) {
                await b2SaveTableStore(b2Config, mergedDoc).catch(() => {});
              }
              return mergedDoc.rows;
            });

            if (mergedRows === null) {
              return new Response(JSON.stringify({ error: "Database query failed" }), {
                status: 502,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            if (table === "diary_entries") {
              void syncPublicDiaryEntriesToCommunityStore(
                b2Config,
                user.id,
                mergedRows,
                diaryDeletedIds,
              );
            }

            if (table === "chat_sessions" && expiredToPurge.length > 0) {
              void purgeChatSessionsAndMessages(
                request,
                bearerToken,
                user.id,
                b2Config,
                expiredToPurge,
              );
            }

            const safeRows =
              table === "profiles"
                ? mergedRows.map((r) => ({
                    id: r.id,
                    display_name: r.display_name ?? null,
                    created_at: r.created_at ?? null,
                    updated_at: r.updated_at ?? null,
                    ...(r.id === user.id
                      ? { tour_completed: Boolean(r.tour_completed ?? false) }
                      : {}),
                  }))
                : isB2CommunityTable(table)
                  ? mergedRows.map((r) => {
                      const clean = { ...r };
                      delete clean._b2_updated_at;
                      return clean;
                    })
                  : mergedRows
                      .filter((r) => String(r.user_id ?? "") === user.id)
                      .map((r) => {
                        const clean = { ...r };
                        delete clean._b2_updated_at;
                        return clean;
                      });

            return new Response(JSON.stringify(safeRows), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          // ==================================================================
          // C. Encrypted Database Table Mutate (Insert / Update / Delete in B2 + Supabase)
          // ==================================================================
          if (action === "db-mutate") {
            const table = url.searchParams.get("table") || "";
            const mutateMethod = (url.searchParams.get("method") || "POST").toUpperCase();
            if (!isB2SyncedTable(table)) {
              return new Response(JSON.stringify({ error: "Unsupported B2 table" }), {
                status: 400,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            const rawBodyText = await request.text();
            if (rawBodyText.length > 5 * 1024 * 1024) {
              return new Response(JSON.stringify({ error: "Payload too large" }), {
                status: 413,
                headers: JSON_SECURITY_HEADERS,
              });
            }
            let parsedBody: unknown = null;
            if (rawBodyText) {
              try {
                parsedBody = JSON.parse(rawBodyText) as unknown;
              } catch {
                return new Response(JSON.stringify({ error: "Invalid JSON payload" }), {
                  status: 400,
                  headers: JSON_SECURITY_HEADERS,
                });
              }
            }
            const storeScope = isB2CommunityTable(table) ? B2_COMMUNITY_SCOPE : user.id;

            let diaryRowsAfterMutate: Record<string, unknown>[] | null = null;
            let diaryDeletedAfterMutate: Record<string, string> = {};

            const resultRows = await withUserTableLock(storeScope, table, async () => {
              const sbRes = await fetchUserRowsFromSupabase(request, bearerToken, user.id, table);
              const sbRows = sbRes.rows;
              const b2Doc = b2Config
                ? await b2GetTableStore(b2Config, storeScope, table).catch(() => null)
                : null;
              const { mergedDoc } = mergeB2AndSupabaseRows(storeScope, table, b2Doc, sbRows);

              const rowsById = new Map<string, Record<string, unknown>>();
              for (const r of mergedDoc.rows) {
                if (typeof r.id === "string") rowsById.set(r.id, r);
              }

              const affectedRows: Record<string, unknown>[] = [];
              const nowIso = new Date().toISOString();

              if (mutateMethod === "POST") {
                const rawList = Array.isArray(parsedBody)
                  ? (parsedBody as Record<string, unknown>[])
                  : parsedBody && typeof parsedBody === "object"
                    ? [parsedBody as Record<string, unknown>]
                    : [];
                const inputList = rawList.slice(0, 500);

                for (const rawItem of inputList) {
                  if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
                  const item = sanitizeRecord(rawItem, table);
                  // Deduplicate blog_likes by (post_id, user_id) and comment_votes by (comment_id, user_id)
                  if (table === "blog_likes" && typeof item.post_id === "string") {
                    for (const [existingId, existingRow] of rowsById.entries()) {
                      if (existingRow.post_id === item.post_id && existingRow.user_id === user.id) {
                        rowsById.delete(existingId);
                      }
                    }
                  } else if (table === "comment_votes" && typeof item.comment_id === "string") {
                    for (const [existingId, existingRow] of rowsById.entries()) {
                      if (
                        existingRow.comment_id === item.comment_id &&
                        existingRow.user_id === user.id
                      ) {
                        rowsById.delete(existingId);
                      }
                    }
                  }

                  const rowId =
                    table === "profiles"
                      ? user.id
                      : typeof item.id === "string" && item.id
                        ? item.id
                        : crypto.randomUUID();
                  const existingRow = rowsById.get(rowId);
                  const existingOwnerId =
                    table === "profiles"
                      ? typeof existingRow?.id === "string"
                        ? existingRow.id
                        : ""
                      : typeof existingRow?.user_id === "string"
                        ? existingRow.user_id
                        : "";
                  if (existingRow && existingOwnerId && existingOwnerId !== user.id) {
                    // Prevent cross-user ID collision or overwrite in shared community tables
                    continue;
                  }
                  const normalized: Record<string, unknown> =
                    table === "profiles"
                      ? {
                          ...(existingRow ?? {}),
                          ...item,
                          id: user.id,
                          updated_at: nowIso,
                          _b2_updated_at: nowIso,
                        }
                      : {
                          ...item,
                          id: rowId,
                          user_id: user.id,
                          _b2_updated_at: nowIso,
                        };
                  if (table === "profiles") {
                    delete normalized.user_id;
                  }
                  if (table === "diary_entries") {
                    normalized.visibility = normalized.is_public ? "public_anon" : "private";
                  }
                  if (table === "comment_votes") {
                    normalized.value = normalized.value === -1 ? -1 : 1;
                  }
                  delete mergedDoc.deletedIds[rowId];
                  rowsById.set(rowId, normalized);
                  const forSupabase = { ...normalized };
                  delete forSupabase._b2_updated_at;
                  affectedRows.push(forSupabase);
                }

                // Write to Supabase (and ensure parent chat_sessions exist before inserting chat_messages)
                let sbWriteErr: string | null = null;
                try {
                  const userClient = getUserScopedClient(request, bearerToken);
                  if (table === "chat_messages" && affectedRows.length > 0) {
                    const sessionIds = Array.from(
                      new Set(
                        affectedRows
                          .map((r) => (typeof r.session_id === "string" ? r.session_id : ""))
                          .filter(Boolean),
                      ),
                    );
                    if (sessionIds.length > 0) {
                      const sessionPlaceholders = sessionIds.map((sid) => ({
                        id: sid,
                        user_id: user.id,
                        title: "New conversation",
                        last_message_at: nowIso,
                      }));
                      await userClient
                        .from("chat_sessions")
                        .upsert(sessionPlaceholders, { onConflict: "id", ignoreDuplicates: true });
                    }
                  }

                  if (table === "blog_likes") {
                    const { error } = await userClient
                      .from("blog_likes")
                      .insert(affectedRows as never);
                    if (error && !error.message.toLowerCase().includes("duplicate")) {
                      sbWriteErr = error.message;
                    }
                  } else {
                    const { error: upsertErr } = await (
                      userClient.from(table as "notes") as ReturnType<typeof userClient.from>
                    ).upsert(affectedRows as never);
                    if (upsertErr) {
                      const { error: insertErr } = await (
                        userClient.from(table as "notes") as ReturnType<typeof userClient.from>
                      ).insert(affectedRows as never);
                      if (insertErr && !insertErr.message.toLowerCase().includes("duplicate")) {
                        sbWriteErr = insertErr.message;
                      }
                    }
                  }
                } catch (err) {
                  sbWriteErr = err instanceof Error ? err.message : "Supabase write failed";
                }
                if (!b2Config && sbWriteErr) {
                  throw new Error(sbWriteErr);
                }
              } else if (mutateMethod === "PATCH") {
                const patchObj =
                  parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
                    ? sanitizeRecord(parsedBody as Record<string, unknown>, table)
                    : {};
                const safePatch: Record<string, unknown> = { ...patchObj };
                delete safePatch.user_id;
                delete safePatch.id;
                delete safePatch._b2_updated_at;
                const hasUpdatedAtColumn =
                  table === "diary_entries" ||
                  table === "diary_folders" ||
                  table === "notes" ||
                  table === "note_folders" ||
                  table === "blog_posts" ||
                  table === "blog_comments" ||
                  table === "profiles";
                if (hasUpdatedAtColumn && !safePatch.updated_at) {
                  safePatch.updated_at = nowIso;
                }
                if (table === "diary_entries" && safePatch.is_public !== undefined) {
                  safePatch.visibility = safePatch.is_public ? "public_anon" : "private";
                }
                const matched = filterRowsByQueryParams(
                  Array.from(rowsById.values()),
                  url.searchParams,
                ).filter((r) =>
                  table === "profiles"
                    ? String(r.id ?? "") === user.id
                    : String(r.user_id ?? "") === user.id,
                );

                if (
                  matched.length === 0 &&
                  table === "chat_sessions" &&
                  url.searchParams.get("id")?.startsWith("eq.")
                ) {
                  const targetSessionId = url.searchParams.get("id")!.slice(3);
                  if (targetSessionId) {
                    const synthesized: Record<string, unknown> = {
                      id: targetSessionId,
                      user_id: user.id,
                      title: "New conversation",
                      title_iv: null,
                      created_at: nowIso,
                      last_message_at: nowIso,
                      ...safePatch,
                      _b2_updated_at: nowIso,
                    };
                    delete mergedDoc.deletedIds[targetSessionId];
                    rowsById.set(targetSessionId, synthesized);
                    const cleanRow = { ...synthesized };
                    delete cleanRow._b2_updated_at;
                    affectedRows.push(cleanRow);
                  }
                } else {
                  for (const row of matched) {
                    const rowId = String(row.id);
                    const updated: Record<string, unknown> =
                      table === "profiles"
                        ? {
                            ...row,
                            ...safePatch,
                            id: user.id,
                            _b2_updated_at: nowIso,
                          }
                        : {
                            ...row,
                            ...safePatch,
                            id: rowId,
                            user_id: user.id,
                            _b2_updated_at: nowIso,
                          };
                    if (table === "profiles") {
                      delete updated.user_id;
                    }
                    rowsById.set(rowId, updated);
                    const cleanRow = { ...updated };
                    delete cleanRow._b2_updated_at;
                    affectedRows.push(cleanRow);
                  }
                }

                // Update in Supabase
                try {
                  const userClient = getUserScopedClient(request, bearerToken);
                  if (table === "chat_sessions" && affectedRows.length > 0) {
                    await userClient.from("chat_sessions").upsert(affectedRows as never);
                  } else if (table === "profiles") {
                    for (const row of affectedRows) {
                      await userClient
                        .from("profiles")
                        .update(safePatch as never)
                        .eq("id", String(row.id));
                    }
                  } else {
                    for (const row of affectedRows) {
                      await (
                        userClient.from(table as "notes") as ReturnType<typeof userClient.from>
                      )
                        .update(safePatch as never)
                        .eq("id" as never, String(row.id) as never)
                        .eq("user_id" as never, user.id as never);
                    }
                  }
                } catch {
                  // Ignore Supabase quota errors when B2 is active
                }
              } else if (mutateMethod === "DELETE") {
                const matched = filterRowsByQueryParams(
                  Array.from(rowsById.values()),
                  url.searchParams,
                ).filter((r) =>
                  table === "profiles"
                    ? String(r.id ?? "") === user.id
                    : String(r.user_id ?? "") === user.id,
                );

                for (const row of matched) {
                  const rowId = String(row.id);
                  rowsById.delete(rowId);
                  mergedDoc.deletedIds[rowId] = nowIso;
                  const cleanRow = { ...row };
                  delete cleanRow._b2_updated_at;
                  affectedRows.push(cleanRow);
                }

                // Delete in Supabase (both matched rows and any explicit id filter)
                try {
                  const userClient = getUserScopedClient(request, bearerToken);
                  for (const row of affectedRows) {
                    if (table === "profiles") {
                      await userClient.from("profiles").delete().eq("id", user.id);
                    } else {
                      await (
                        userClient.from(table as "notes") as ReturnType<typeof userClient.from>
                      )
                        .delete()
                        .eq("id" as never, String(row.id) as never)
                        .eq("user_id" as never, user.id as never);
                    }
                  }
                  const eqId = url.searchParams.get("id");
                  if (
                    affectedRows.length === 0 &&
                    eqId?.startsWith("eq.") &&
                    table !== "profiles"
                  ) {
                    await (userClient.from(table as "notes") as ReturnType<typeof userClient.from>)
                      .delete()
                      .eq("id" as never, eqId.slice(3) as never)
                      .eq("user_id" as never, user.id as never);
                  }
                } catch {
                  // Ignore
                }
              }

              mergedDoc.rows = Array.from(rowsById.values());
              mergedDoc.updatedAt = nowIso;

              if (table === "diary_entries") {
                diaryRowsAfterMutate = mergedDoc.rows;
                diaryDeletedAfterMutate = mergedDoc.deletedIds;
              }

              if (b2Config) {
                await b2SaveTableStore(b2Config, mergedDoc);
              }

              return affectedRows;
            });

            if (table === "diary_entries" && b2Config && diaryRowsAfterMutate) {
              await syncPublicDiaryEntriesToCommunityStore(
                b2Config,
                user.id,
                diaryRowsAfterMutate,
                diaryDeletedAfterMutate,
              );
            }

            if (table === "chat_sessions" && mutateMethod === "DELETE" && resultRows.length > 0) {
              const deletedSessionIds = resultRows
                .map((r) => (typeof r.id === "string" ? r.id : ""))
                .filter(Boolean);
              if (deletedSessionIds.length > 0) {
                await purgeChatSessionsAndMessages(
                  request,
                  bearerToken,
                  user.id,
                  b2Config,
                  deletedSessionIds,
                );
              }
            }

            return new Response(JSON.stringify(resultRows), {
              status: mutateMethod === "POST" ? 201 : 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          // ==================================================================
          // D. Binary File Storage Operations (Gallery & Media Buckets)
          // ==================================================================
          if (!ALLOWED_BUCKETS.has(bucket)) {
            return new Response(JSON.stringify({ error: "Invalid storage bucket" }), {
              status: 400,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          // 1. Upload Object
          if (action === "upload") {
            if (!path) {
              return new Response(JSON.stringify({ error: "Missing path parameter" }), {
                status: 400,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            if (!isAllowedStoragePath(user, bucket, path, false)) {
              return new Response(
                JSON.stringify({ error: "Forbidden: path not permitted for user" }),
                {
                  status: 403,
                  headers: JSON_SECURITY_HEADERS,
                },
              );
            }

            let fileBuffer: ArrayBuffer;
            let contentType = request.headers.get("content-type") || "application/octet-stream";

            if (contentType.toLowerCase().includes("multipart/form-data")) {
              const fd = await request.formData();
              let foundBlob: Blob | null = null;
              for (const [, val] of fd.entries()) {
                if (val instanceof Blob) {
                  foundBlob = val;
                  if (val.type) contentType = val.type;
                  break;
                }
              }
              if (!foundBlob) {
                return new Response(
                  JSON.stringify({ error: "No file found in multipart upload" }),
                  {
                    status: 400,
                    headers: JSON_SECURITY_HEADERS,
                  },
                );
              }
              fileBuffer = await foundBlob.arrayBuffer();
            } else {
              fileBuffer = await request.arrayBuffer();
            }

            if (fileBuffer.byteLength > 20 * 1024 * 1024) {
              return new Response(JSON.stringify({ error: "Uploaded file exceeds 20 MB limit" }), {
                status: 413,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            const safeUploadPath = normalizeStoragePath(path);
            const safeUploadMime = sanitizeUploadContentType(contentType, bucket, safeUploadPath);

            // Upload to Backblaze B2 when configured
            if (b2Config) {
              await b2PutStorageObject(
                b2Config,
                bucket,
                safeUploadPath,
                fileBuffer,
                safeUploadMime,
              );
              // Best-effort mirror to Supabase Storage in background
              void adminClient.storage
                .from(bucket)
                .upload(safeUploadPath, fileBuffer, { contentType: safeUploadMime, upsert: true })
                .catch(() => {});

              return new Response(
                JSON.stringify({
                  Key: `${bucket}/${safeUploadPath}`,
                  Id: crypto.randomUUID(),
                  fullPath: `${bucket}/${safeUploadPath}`,
                  storage: "b2",
                }),
                {
                  status: 200,
                  headers: JSON_SECURITY_HEADERS,
                },
              );
            }

            const { data, error } = await adminClient.storage
              .from(bucket)
              .upload(safeUploadPath, fileBuffer, {
                contentType: safeUploadMime,
                upsert: true,
              });

            if (error) {
              return new Response(JSON.stringify({ error: "Storage upload failed" }), {
                status: 400,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            return new Response(
              JSON.stringify({
                Key: `${bucket}/${safeUploadPath}`,
                Id: data?.id || crypto.randomUUID(),
                fullPath: data?.fullPath || `${bucket}/${safeUploadPath}`,
              }),
              {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              },
            );
          }

          // 2. Batch Signed URLs
          if (action === "sign") {
            const body = (await request.json().catch(() => ({}))) as { paths?: string[] };
            const paths = (body.paths ?? [])
              .slice(0, 500)
              .filter((p): p is string => typeof p === "string" && Boolean(p));

            const authorizedPaths = paths
              .map((p) => normalizeStoragePath(p))
              .filter((p) => p && isAllowedStoragePath(user, bucket, p, true));

            if (authorizedPaths.length === 0) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            const signedItems = await Promise.all(
              authorizedPaths.map(async (p) => {
                const dlUrl = await createSignedProxyDownloadUrl(request, bucket, p, 60 * 60);
                return {
                  error: null,
                  path: p,
                  signedURL: dlUrl,
                  signedUrl: dlUrl,
                };
              }),
            );
            return new Response(JSON.stringify(signedItems), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          // 3. Single Signed URL
          if (action === "sign-single") {
            const body = (await request.json().catch(() => ({}))) as { path?: string };
            const targetPath = body.path || path;
            const normalizedTarget = normalizeStoragePath(targetPath);
            if (!normalizedTarget) {
              return new Response(JSON.stringify({ error: "Missing or invalid path" }), {
                status: 400,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            if (!isAllowedStoragePath(user, bucket, normalizedTarget, true)) {
              return new Response(
                JSON.stringify({ error: "Forbidden: unauthorized access to object" }),
                {
                  status: 403,
                  headers: JSON_SECURITY_HEADERS,
                },
              );
            }

            const dlUrl = await createSignedProxyDownloadUrl(
              request,
              bucket,
              normalizedTarget,
              60 * 60,
            );
            return new Response(JSON.stringify({ signedURL: dlUrl, signedUrl: dlUrl }), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          // 4. Batch Remove Objects
          if (action === "remove") {
            const body = (await request.json().catch(() => ({}))) as { prefixes?: string[] };
            const prefixes = (body.prefixes ?? [])
              .slice(0, 500)
              .filter(
                (p): p is string =>
                  typeof p === "string" && isAllowedStoragePath(user, bucket, p, false),
              )
              .map((p) => normalizeStoragePath(p))
              .filter(Boolean);

            if (prefixes.length === 0) {
              return new Response(JSON.stringify([]), {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            if (b2Config) {
              await b2DeleteStorageObjects(b2Config, bucket, prefixes);
              void adminClient.storage
                .from(bucket)
                .remove(prefixes)
                .catch(() => {});
              return new Response(JSON.stringify(prefixes.map((p) => ({ name: p }))), {
                status: 200,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            const { data, error } = await adminClient.storage.from(bucket).remove(prefixes);
            if (error) {
              return new Response(JSON.stringify({ error: "Storage remove failed" }), {
                status: 400,
                headers: JSON_SECURITY_HEADERS,
              });
            }

            return new Response(JSON.stringify(data ?? []), {
              status: 200,
              headers: JSON_SECURITY_HEADERS,
            });
          }

          return new Response(JSON.stringify({ error: "Unsupported storage action" }), {
            status: 400,
            headers: JSON_SECURITY_HEADERS,
          });
        } catch {
          return new Response(
            JSON.stringify({
              error: "Internal storage error",
            }),
            { status: 500, headers: JSON_SECURITY_HEADERS },
          );
        }
      },
    },
  },
});

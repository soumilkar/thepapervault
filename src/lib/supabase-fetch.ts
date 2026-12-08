// Safe fetch wrapper for Supabase's new opaque API keys (`sb_publishable_...` / `sb_secret_...`).
//
// Unlike legacy JWT `anon` / `service_role` keys, `sb_publishable_` and `sb_secret_` keys are
// opaque non-JWT tokens that MUST be sent only in the `apikey` header — NEVER in
// `Authorization: Bearer ...` (which causes Supabase PostgREST / Storage / Auth gateways to
// reject the request with 401 Invalid JWT when no user session token is present).
//
// Real user session JWTs (`Authorization: Bearer eyJ...`) are always preserved untouched.

export function isPublishableSupabaseKey(token: string): boolean {
  return cleanSupabaseEnvValue(token).startsWith("sb_publishable_");
}

export function isSecretSupabaseKey(token: string): boolean {
  return cleanSupabaseEnvValue(token).startsWith("sb_secret_");
}

export function isOpaqueSupabaseApiKey(token: string): boolean {
  const trimmed = cleanSupabaseEnvValue(token);
  return trimmed.startsWith("sb_publishable_") || trimmed.startsWith("sb_secret_");
}

export function isLegacySupabaseJwtKey(token: string): boolean {
  const trimmed = cleanSupabaseEnvValue(token);
  return trimmed.startsWith("eyJ") && trimmed.split(".").length === 3;
}

export function cleanSupabaseEnvValue(raw: string | undefined | null): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
}

/**
 * Picks the best publishable/anon Supabase API key from candidate env values.
 * Always prefers a modern `sb_publishable_...` key over any legacy JWT `anon` key so
 * leftover legacy env vars (e.g. SUPABASE_ANON_KEY / VITE_SUPABASE_ANON_KEY on Vercel)
 * never cause "Legacy API keys are disabled" errors. Never returns a `sb_secret_` key.
 */
export function pickPreferredSupabasePublicKey(
  candidates: readonly (string | undefined | null)[],
): string {
  const cleaned = candidates
    .map((c) => cleanSupabaseEnvValue(c))
    .filter((c) => Boolean(c) && !c.startsWith("sb_secret_"));
  const publishable = cleaned.find((c) => c.startsWith("sb_publishable_"));
  if (publishable) return publishable;
  return cleaned[0] ?? "";
}

/**
 * Picks the best server-side secret Supabase API key from candidate env values.
 * Always prefers a modern `sb_secret_...` key over a legacy JWT `service_role` key.
 */
export function pickPreferredSupabaseSecretKey(
  candidates: readonly (string | undefined | null)[],
): string {
  const cleaned = candidates.map((c) => cleanSupabaseEnvValue(c)).filter(Boolean);
  const secret = cleaned.find((c) => c.startsWith("sb_secret_"));
  if (secret) return secret;
  return cleaned[0] ?? "";
}

/**
 * Picks the best server-side Supabase API key when either publishable or secret works.
 * Priority: `sb_publishable_` > `sb_secret_` > legacy fallback.
 */
export function pickPreferredSupabaseServerKey(
  candidates: readonly (string | undefined | null)[],
): string {
  const cleaned = candidates.map((c) => cleanSupabaseEnvValue(c)).filter(Boolean);
  const publishable = cleaned.find((c) => c.startsWith("sb_publishable_"));
  if (publishable) return publishable;
  const secret = cleaned.find((c) => c.startsWith("sb_secret_"));
  if (secret) return secret;
  return cleaned[0] ?? "";
}

export function stripOpaqueApiKeyBearerFromHeaders(headers: Headers): Headers {
  const auth = headers.get("authorization") || headers.get("Authorization") || "";
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1] && isOpaqueSupabaseApiKey(match[1])) {
      headers.delete("authorization");
      headers.delete("Authorization");
    }
  }
  return headers;
}

export function createSupabaseOpaqueKeySafeFetch(
  baseFetch: typeof fetch = (...args) => globalThis.fetch(...args),
): typeof fetch {
  return async (input, init) => {
    const mergedHeaders = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }
    stripOpaqueApiKeyBearerFromHeaders(mergedHeaders);

    if (input instanceof Request) {
      const nextReq = new Request(input, {
        ...init,
        headers: mergedHeaders,
      });
      return baseFetch(nextReq);
    }

    return baseFetch(input, {
      ...init,
      headers: mergedHeaders,
    });
  };
}

// Safe fetch wrapper for Supabase's new opaque API keys (`sb_publishable_...` / `sb_secret_...`).
//
// Unlike legacy JWT `anon` / `service_role` keys, `sb_publishable_` and `sb_secret_` keys are
// opaque non-JWT tokens that MUST be sent only in the `apikey` header — NEVER in
// `Authorization: Bearer ...` (which causes Supabase PostgREST / Storage / Auth gateways to
// reject the request with 401 Invalid JWT when no user session token is present).
//
// Real user session JWTs (`Authorization: Bearer eyJ...`) are always preserved untouched.

export function isOpaqueSupabaseApiKey(token: string): boolean {
  const trimmed = token.trim();
  return trimmed.startsWith("sb_publishable_") || trimmed.startsWith("sb_secret_");
}

export function cleanSupabaseEnvValue(raw: string | undefined | null): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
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

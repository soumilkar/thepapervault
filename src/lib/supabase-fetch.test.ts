/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cleanSupabaseEnvValue,
  createSupabaseOpaqueKeySafeFetch,
  isLegacySupabaseJwtKey,
  isOpaqueSupabaseApiKey,
  pickPreferredSupabasePublicKey,
  pickPreferredSupabaseSecretKey,
  pickPreferredSupabaseServerKey,
  stripOpaqueApiKeyBearerFromHeaders,
} from "@/lib/supabase-fetch";

describe("Supabase opaque API key safe fetch (sb_publishable_ / sb_secret_)", () => {
  it("recognizes opaque Supabase publishable and secret keys", () => {
    assert.equal(isOpaqueSupabaseApiKey("sb_publishable_abc123"), true);
    assert.equal(isOpaqueSupabaseApiKey("sb_secret_xyz789"), true);
    assert.equal(isOpaqueSupabaseApiKey("  sb_publishable_trimmed  "), true);
    assert.equal(isOpaqueSupabaseApiKey("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.a.b"), false);
    assert.equal(isLegacySupabaseJwtKey("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.a.b"), true);
    assert.equal(isLegacySupabaseJwtKey("sb_publishable_abc123"), false);
  });

  it("prefers modern sb_publishable_ and sb_secret_ keys over leftover legacy JWT env vars", () => {
    const legacyAnon = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacyanon.sig";
    const legacySrv = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacysrv.sig";
    const pubKey = "sb_publishable_live_123";
    const secKey = "sb_secret_live_456";

    // Even if a legacy JWT appears earlier in candidate order, sb_publishable_ must win
    assert.equal(pickPreferredSupabasePublicKey([legacyAnon, "", undefined, pubKey]), pubKey);
    // Public key selector must never return a sb_secret_ key
    assert.equal(pickPreferredSupabasePublicKey([secKey, legacyAnon]), legacyAnon);
    // Secret key selector prefers sb_secret_ even if legacy service_role comes first
    assert.equal(pickPreferredSupabaseSecretKey([legacySrv, secKey]), secKey);
    // Server selector priority: sb_publishable_ > sb_secret_ > legacy
    assert.equal(pickPreferredSupabaseServerKey([legacyAnon, secKey, pubKey]), pubKey);
    assert.equal(pickPreferredSupabaseServerKey([legacyAnon, secKey]), secKey);
  });

  it("cleans whitespace and accidental surrounding quotes from env vars", () => {
    assert.equal(cleanSupabaseEnvValue('  "sb_publishable_123"  '), "sb_publishable_123");
    assert.equal(
      cleanSupabaseEnvValue("'https://example.supabase.co'"),
      "https://example.supabase.co",
    );
    assert.equal(cleanSupabaseEnvValue(undefined), "");
  });

  it("strips Authorization Bearer when it contains an opaque Supabase API key while preserving apikey", () => {
    const h1 = new Headers({
      apikey: "sb_publishable_abc123",
      Authorization: "Bearer sb_publishable_abc123",
    });
    stripOpaqueApiKeyBearerFromHeaders(h1);
    assert.equal(h1.get("apikey"), "sb_publishable_abc123");
    assert.equal(h1.get("authorization"), null);

    const h2 = new Headers({
      apikey: "sb_secret_xyz789",
      authorization: "Bearer sb_secret_xyz789",
    });
    stripOpaqueApiKeyBearerFromHeaders(h2);
    assert.equal(h2.get("apikey"), "sb_secret_xyz789");
    assert.equal(h2.get("authorization"), null);
  });

  it("preserves real user session JWT Authorization headers untouched", async () => {
    let seenAuth: string | null = null;
    let seenApiKey: string | null = null;
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      seenAuth = headers.get("authorization");
      seenApiKey = headers.get("apikey");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const safeFetch = createSupabaseOpaqueKeySafeFetch(mockFetch);

    // 1. Opaque secret key in Bearer must be stripped
    await safeFetch("https://example.supabase.co/rest/v1/notes", {
      headers: {
        apikey: "sb_secret_test_key",
        Authorization: "Bearer sb_secret_test_key",
      },
    });
    assert.equal(seenApiKey, "sb_secret_test_key");
    assert.equal(seenAuth, null);

    // 2. Real user JWT in Bearer must be preserved
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEifQ.sig";
    await safeFetch("https://example.supabase.co/rest/v1/notes", {
      headers: {
        apikey: "sb_publishable_test_key",
        Authorization: `Bearer ${jwt}`,
      },
    });
    assert.equal(seenApiKey, "sb_publishable_test_key");
    assert.equal(seenAuth, `Bearer ${jwt}`);
  });
});

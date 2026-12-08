import { createMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "./types";
import {
  cleanSupabaseEnvValue,
  createSupabaseOpaqueKeySafeFetch,
  pickPreferredSupabasePublicKey,
} from "@/lib/supabase-fetch";
import { readServerEnv } from "@/lib/b2-storage";

export const requireSupabaseAuth = createMiddleware({ type: "function" }).server(
  async ({ next }) => {
    const request = getRequest();

    const SUPABASE_URL = cleanSupabaseEnvValue(
      readServerEnv("SUPABASE_URL", request) ||
        readServerEnv("VITE_SUPABASE_URL", request) ||
        readServerEnv("NEXT_PUBLIC_SUPABASE_URL", request) ||
        process.env.SUPABASE_URL ||
        process.env.VITE_SUPABASE_URL,
    );
    const SUPABASE_KEY = pickPreferredSupabasePublicKey([
      readServerEnv("SUPABASE_PUBLISHABLE_KEY", request),
      readServerEnv("VITE_SUPABASE_PUBLISHABLE_KEY", request),
      readServerEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", request),
      readServerEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY", request),
      readServerEnv("SUPABASE_ANON_KEY", request),
      readServerEnv("VITE_SUPABASE_ANON_KEY", request),
      readServerEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", request),
      process.env.SUPABASE_PUBLISHABLE_KEY,
      process.env.VITE_SUPABASE_PUBLISHABLE_KEY,
      process.env.SUPABASE_ANON_KEY,
      process.env.VITE_SUPABASE_ANON_KEY,
    ]);

    if (!request?.headers) {
      throw new Error("Unauthorized: No request headers available");
    }

    const authHeader = request.headers.get("authorization");

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new Error("Unauthorized: Bearer token required");
    }

    const token = authHeader.replace("Bearer ", "");
    if (!token) {
      throw new Error("Unauthorized: No token provided");
    }

    if (!SUPABASE_URL || !SUPABASE_KEY) {
      throw new Error("Unauthorized: Authentication service is not configured");
    }

    const supabase = createClient<Database>(SUPABASE_URL, SUPABASE_KEY, {
      global: {
        fetch: createSupabaseOpaqueKeySafeFetch(),
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      auth: {
        storage: undefined,
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const { data, error } = await supabase.auth.getClaims(token);
    if (!error && data?.claims?.sub) {
      return next({
        context: {
          supabase,
          userId: data.claims.sub,
          claims: data.claims,
        },
      });
    }

    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData?.user?.id) {
      throw new Error("Unauthorized: Invalid token");
    }

    return next({
      context: {
        supabase,
        userId: userData.user.id,
        claims: { sub: userData.user.id, email: userData.user.email },
      },
    });
  },
);

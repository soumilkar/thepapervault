// Server-side Supabase client with service role key - bypasses RLS.
// Use this for admin operations in server functions and server routes only.
// For user-authenticated queries (with RLS), use the auth middleware instead.
import { createClient } from "@supabase/supabase-js";
import type { Database } from "./types";
import { supabase } from "./client";
import {
  cleanSupabaseEnvValue,
  createSupabaseOpaqueKeySafeFetch,
  pickPreferredSupabaseSecretKey,
} from "@/lib/supabase-fetch";
import { readServerEnv } from "@/lib/b2-storage";

function createSupabaseAdminClient() {
  const SUPABASE_URL = cleanSupabaseEnvValue(
    readServerEnv("SUPABASE_URL") ||
      readServerEnv("VITE_SUPABASE_URL") ||
      readServerEnv("NEXT_PUBLIC_SUPABASE_URL") ||
      process.env.SUPABASE_URL ||
      process.env.VITE_SUPABASE_URL,
  );
  const SUPABASE_SECRET_KEY = pickPreferredSupabaseSecretKey([
    readServerEnv("SUPABASE_SECRET_KEY"),
    readServerEnv("SUPABASE_SERVICE_ROLE_KEY"),
    process.env.SUPABASE_SECRET_KEY,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
  ]);

  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    console.warn(
      "[Supabase] Missing SUPABASE_URL or SUPABASE_SECRET_KEY — falling back to standard client",
    );
    return supabase;
  }

  return createClient<Database>(SUPABASE_URL, SUPABASE_SECRET_KEY, {
    auth: {
      storage: undefined,
      persistSession: false,
      autoRefreshToken: false,
    },
    global: {
      fetch: createSupabaseOpaqueKeySafeFetch(),
    },
  });
}

let _supabaseAdmin: ReturnType<typeof createSupabaseAdminClient> | undefined;

export const supabaseAdmin = new Proxy({} as ReturnType<typeof createSupabaseAdminClient>, {
  get(_, prop, receiver) {
    if (!_supabaseAdmin) _supabaseAdmin = createSupabaseAdminClient();
    return Reflect.get(_supabaseAdmin, prop, receiver);
  },
});

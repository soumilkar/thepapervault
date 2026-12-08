import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  CompanionKeyMismatchError,
  decryptCompanionRequest,
  encryptStreamChunk,
  getServerTransportPublicKey,
  type EncryptedCompanionEnvelope,
} from "@/lib/companion-transport";
import { getGroqSttModels, markGroqModelUnavailable } from "@/lib/groq-models";
import { authenticateApiRequest, type AuthGuardResult } from "@/lib/session-security";
import { cleanSupabaseEnvValue, pickPreferredSupabasePublicKey } from "@/lib/supabase-fetch";
import {
  ALLOWED_TRANSCRIBE_AUDIO_MIMES,
  MAX_TRANSCRIBE_AUDIO_BYTES,
  extensionForAudioMime,
  extractAccurateTranscript,
  type WhisperTranscriptionResponse,
} from "@/lib/voice-transcription-utils";

const InputSchema = z.object({
  audioBase64: z
    .string()
    .min(16)
    .max(16_800_000)
    .regex(/^[A-Za-z0-9+/=\r\n]+$/, "Invalid base64 audio data"),
  mimeType: z.enum(ALLOWED_TRANSCRIBE_AUDIO_MIMES),
  language: z
    .string()
    .regex(/^[a-z]{2}$/i)
    .optional(),
  prompt: z.string().max(240).optional(),
});

const EnvelopeSchema = z.object({
  v: z.literal(3),
  kid: z.string().min(8).max(64),
  epk: z.string().min(40).max(200),
  pqCt: z.string().min(2000).max(2400),
  ts: z.number(),
  salt: z.string().min(16).max(128),
  iv: z.string().min(8).max(64),
  ct: z.string().min(16).max(24_000_000),
});

type RuntimeRequest = Request & {
  runtime?: {
    cloudflare?: {
      env?: Record<string, unknown>;
    };
  };
};

function readRuntimeEnv(key: string, request?: Request): string {
  const reqEnv = (request as RuntimeRequest | undefined)?.runtime?.cloudflare?.env;
  if (reqEnv && typeof reqEnv[key] === "string" && reqEnv[key]) {
    return (reqEnv[key] as string).trim();
  }
  const globalEnv = (globalThis as { __env__?: Record<string, unknown> }).__env__;
  if (globalEnv && typeof globalEnv[key] === "string" && globalEnv[key]) {
    return (globalEnv[key] as string).trim();
  }
  if (typeof process !== "undefined" && process.env) {
    const val = process.env[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function getGroqApiKey(request?: Request): string {
  return (
    readRuntimeEnv("GROQ_API_KEY", request) ||
    (typeof process !== "undefined" && process.env.GROQ_API_KEY
      ? process.env.GROQ_API_KEY.trim()
      : "") ||
    ""
  );
}

function getGroqSttModelOverride(request?: Request): string {
  return (
    readRuntimeEnv("GROQ_STT_MODEL", request) ||
    (typeof process !== "undefined" && process.env.GROQ_STT_MODEL
      ? process.env.GROQ_STT_MODEL.trim()
      : "") ||
    ""
  );
}

const MAX_TRANSCRIBE_NONCES = 500;
const usedTranscribeNonces = new Map<string, number>();

function checkAndRecordNonce(nonceKey: string): boolean {
  const now = Date.now();
  const existing = usedTranscribeNonces.get(nonceKey);
  if (existing && existing > now) {
    return false;
  }
  if (usedTranscribeNonces.size >= MAX_TRANSCRIBE_NONCES) {
    for (const [k, exp] of usedTranscribeNonces) {
      if (exp <= now || usedTranscribeNonces.size >= MAX_TRANSCRIBE_NONCES) {
        usedTranscribeNonces.delete(k);
      }
    }
  }
  usedTranscribeNonces.set(nonceKey, now + 6 * 60 * 1000);
  return true;
}

const TRANSCRIBE_RATE_WINDOW_MS = 60_000;
const TRANSCRIBE_RATE_MAX_REQUESTS = 80;
const transcribeRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkTranscribeRateLimit(userId: string): boolean {
  const now = Date.now();
  if (transcribeRateBuckets.size > 1000) {
    for (const [k, v] of transcribeRateBuckets) {
      if (v.resetAt <= now) transcribeRateBuckets.delete(k);
    }
  }
  const existing = transcribeRateBuckets.get(userId);
  if (!existing || existing.resetAt <= now) {
    transcribeRateBuckets.set(userId, { count: 1, resetAt: now + TRANSCRIBE_RATE_WINDOW_MS });
    return true;
  }
  existing.count += 1;
  return existing.count <= TRANSCRIBE_RATE_MAX_REQUESTS;
}

async function authenticateTranscribeRequest(request: Request): Promise<AuthGuardResult> {
  const url = cleanSupabaseEnvValue(
    readRuntimeEnv("SUPABASE_URL", request) ||
      readRuntimeEnv("VITE_SUPABASE_URL", request) ||
      readRuntimeEnv("NEXT_PUBLIC_SUPABASE_URL", request) ||
      (typeof process !== "undefined"
        ? process.env.SUPABASE_URL ||
          process.env.VITE_SUPABASE_URL ||
          process.env.NEXT_PUBLIC_SUPABASE_URL ||
          ""
        : "") ||
      import.meta.env.VITE_SUPABASE_URL ||
      "",
  );
  const anonKey = pickPreferredSupabasePublicKey([
    readRuntimeEnv("SUPABASE_PUBLISHABLE_KEY", request),
    readRuntimeEnv("VITE_SUPABASE_PUBLISHABLE_KEY", request),
    readRuntimeEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", request),
    readRuntimeEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY", request),
    readRuntimeEnv("SUPABASE_ANON_KEY", request),
    readRuntimeEnv("VITE_SUPABASE_ANON_KEY", request),
    readRuntimeEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", request),
    typeof process !== "undefined" ? process.env.SUPABASE_PUBLISHABLE_KEY : "",
    typeof process !== "undefined" ? process.env.VITE_SUPABASE_PUBLISHABLE_KEY : "",
    typeof process !== "undefined" ? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY : "",
    typeof process !== "undefined" ? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY : "",
    typeof process !== "undefined" ? process.env.SUPABASE_ANON_KEY : "",
    typeof process !== "undefined" ? process.env.VITE_SUPABASE_ANON_KEY : "",
    import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
    import.meta.env.VITE_SUPABASE_ANON_KEY,
  ]);

  return authenticateApiRequest(request, { url, anonKey });
}

function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(clean, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function transcribeWithGroqWhisper(
  apiKey: string,
  audioBytes: Uint8Array,
  mimeType: string,
  requestSignal: AbortSignal,
  language?: string,
  modelOverride?: string,
  prompt?: string,
): Promise<string> {
  const candidateModels = await getGroqSttModels(apiKey, modelOverride);
  const ext = extensionForAudioMime(mimeType);
  let lastErr = "Voice transcription failed";

  for (const model of candidateModels) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 45_000);
    const onAbort = () => controller.abort();
    requestSignal.addEventListener("abort", onAbort, { once: true });

    try {
      const form = new FormData();
      const audioBlob = new Blob([audioBytes as unknown as BlobPart], { type: mimeType });
      form.append("file", audioBlob, `voice.${ext}`);
      form.append("model", model);
      form.append("temperature", "0");
      form.append("response_format", "verbose_json");
      if (language) {
        form.append("language", language.toLowerCase());
      }
      if (prompt && prompt.trim()) {
        form.append("prompt", prompt.trim().slice(0, 240));
      }

      const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        body: form,
        signal: controller.signal,
      });

      if (res.ok) {
        const json = (await res.json()) as WhisperTranscriptionResponse;
        return extractAccurateTranscript(json);
      }

      lastErr = await res.text().catch(() => `HTTP ${res.status}`);
      if (res.status === 404 || res.status === 400) {
        markGroqModelUnavailable(model);
      }
      if (res.status === 401 || res.status === 403) {
        break;
      }
    } finally {
      clearTimeout(timeoutId);
      requestSignal.removeEventListener("abort", onAbort);
    }
  }

  throw new Error(lastErr);
}

const SECURITY_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

const MAX_VOICE_TRANSCRIBE_BODY_BYTES = 18 * 1024 * 1024;

export const Route = createFileRoute("/api/voice-transcribe")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const pubInfo = await getServerTransportPublicKey(request);
        return new Response(JSON.stringify(pubInfo), {
          status: 200,
          headers: SECURITY_HEADERS,
        });
      },
      POST: async ({ request }) => {
        try {
          const authGuard = await authenticateTranscribeRequest(request);
          if (!authGuard.ok) {
            return new Response(
              JSON.stringify({
                error: authGuard.error || "Please sign in to transcribe voice notes.",
                code: authGuard.code,
              }),
              {
                status: authGuard.status,
                headers: {
                  ...SECURITY_HEADERS,
                  "X-PV-Session-Error": authGuard.code,
                },
              },
            );
          }
          const auth = authGuard.session;

          if (!checkTranscribeRateLimit(auth.userId)) {
            return new Response(
              JSON.stringify({
                error: "Too many voice transcription requests. Please wait a moment.",
              }),
              {
                status: 429,
                headers: {
                  ...SECURITY_HEADERS,
                  "Retry-After": "15",
                },
              },
            );
          }

          const rawBodyText = await request.text();
          if (rawBodyText.length > MAX_VOICE_TRANSCRIBE_BODY_BYTES) {
            return new Response(JSON.stringify({ error: "Audio payload exceeds safety limit." }), {
              status: 413,
              headers: SECURITY_HEADERS,
            });
          }

          let rawBody: unknown;
          try {
            rawBody = JSON.parse(rawBodyText) as unknown;
          } catch {
            return new Response(JSON.stringify({ error: "Invalid request payload." }), {
              status: 400,
              headers: SECURITY_HEADERS,
            });
          }

          const envelopeCheck = EnvelopeSchema.safeParse(rawBody);
          if (!envelopeCheck.success) {
            return new Response(
              JSON.stringify({ error: "Encrypted audio payload envelope required." }),
              {
                status: 400,
                headers: SECURITY_HEADERS,
              },
            );
          }

          const env: EncryptedCompanionEnvelope = envelopeCheck.data;
          let unwrappedPayload: unknown;
          let encryptionCtx: { transportKey: CryptoKey; ts: number };
          try {
            const decrypted = await decryptCompanionRequest(auth.token, env, request);
            unwrappedPayload = decrypted.payload;
            encryptionCtx = { transportKey: decrypted.transportKey, ts: decrypted.ts };
          } catch (err) {
            if (err instanceof CompanionKeyMismatchError) {
              return new Response(JSON.stringify({ error: "Transport key rotated." }), {
                status: 409,
                headers: {
                  ...SECURITY_HEADERS,
                  "X-Companion-Key-Mismatch": "1",
                },
              });
            }
            return new Response(
              JSON.stringify({ error: "Failed to verify encrypted audio payload." }),
              {
                status: 400,
                headers: SECURITY_HEADERS,
              },
            );
          }

          const nonceKey = `${auth.userId}:${env.kid}:${env.salt}:${env.iv}`;
          if (!checkAndRecordNonce(nonceKey)) {
            return new Response(JSON.stringify({ error: "Replay request rejected." }), {
              status: 400,
              headers: SECURITY_HEADERS,
            });
          }

          const parsed = InputSchema.safeParse(unwrappedPayload);
          if (!parsed.success) {
            return new Response(JSON.stringify({ error: "Invalid audio payload." }), {
              status: 400,
              headers: SECURITY_HEADERS,
            });
          }

          const audioBytes = base64ToUint8Array(parsed.data.audioBase64);
          if (audioBytes.byteLength === 0 || audioBytes.byteLength > MAX_TRANSCRIBE_AUDIO_BYTES) {
            return new Response(
              JSON.stringify({ error: "Audio size is empty or exceeds the 12 MB limit." }),
              {
                status: 413,
                headers: SECURITY_HEADERS,
              },
            );
          }

          const apiKey = getGroqApiKey(request);
          if (!apiKey) {
            return new Response(
              JSON.stringify({
                error: "Voice transcription requires GROQ_API_KEY in environment variables.",
              }),
              { status: 500, headers: SECURITY_HEADERS },
            );
          }

          const modelOverride = getGroqSttModelOverride(request);
          const transcribedText = await transcribeWithGroqWhisper(
            apiKey,
            audioBytes,
            parsed.data.mimeType,
            request.signal,
            parsed.data.language,
            modelOverride,
            parsed.data.prompt,
          );

          // Ephemerally zero decoded audio bytes in RAM immediately after transcription
          audioBytes.fill(0);

          const encryptedFrame = await encryptStreamChunk(
            encryptionCtx.transportKey,
            encryptionCtx.ts,
            0,
            JSON.stringify({ text: transcribedText }),
          );
          return new Response(JSON.stringify({ encryptedFrame: encryptedFrame.trim() }), {
            status: 200,
            headers: {
              ...SECURITY_HEADERS,
              "X-Companion-Encrypted": "1",
            },
          });
        } catch {
          return new Response(
            JSON.stringify({
              error: "Could not transcribe voice note.",
            }),
            { status: 500, headers: SECURITY_HEADERS },
          );
        }
      },
    },
  },
});

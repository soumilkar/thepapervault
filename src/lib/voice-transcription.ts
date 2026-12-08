import { supabase } from "@/integrations/supabase/client";
import {
  decryptStreamChunk,
  postEncryptedCompanionRequest,
  prewarmCompanionTransportKey,
} from "@/lib/companion-transport";
import { getFreshAccessToken } from "@/lib/offline-supabase";
import { encodeMonoWav16, resampleMono } from "@/lib/voice-notes";
import {
  computeAudioChunkWindows,
  MAX_CLIENT_TRANSCRIBE_AUDIO_BYTES,
  MAX_SINGLE_SHOT_TRANSCRIBE_BYTES,
  normalizeTranscribeAudioMime,
  sanitizeTranscribedText,
  stitchTranscriptChunks,
  TRANSCRIBE_CHUNK_OVERLAP_SECONDS,
  TRANSCRIBE_CHUNK_SAMPLE_RATE,
  TRANSCRIBE_CHUNK_SECONDS,
} from "@/lib/voice-transcription-utils";

const TRANSCRIBE_ENDPOINT = "/api/voice-transcribe";
const CHUNK_CONCURRENCY = 3;

export interface TranscribeVoiceOptions {
  onProgress?: (completedChunks: number, totalChunks: number) => void;
  signal?: AbortSignal;
  prompt?: string;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Failed to read voice audio"));
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      const comma = dataUrl.indexOf(",");
      resolve(comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl);
    };
    reader.readAsDataURL(blob);
  });
}

async function resolveTranscribeToken(forceRefresh = false): Promise<string> {
  const fresh = await getFreshAccessToken(forceRefresh).catch(() => null);
  if (fresh) return fresh;
  const { data: sessionData } = await supabase.auth.getSession();
  return sessionData.session?.access_token ?? "";
}

/**
 * Splits long or uncompressed audio blobs into 45-second 16 kHz mono WAV chunks (~1.44 MB each)
 * with 1.5s boundary overlaps so PQC-encrypted payloads always stay well below Vercel's 4.5 MB cap.
 */
async function prepareAudioChunksForTranscription(blob: Blob): Promise<Blob[]> {
  if (blob.size <= MAX_SINGLE_SHOT_TRANSCRIBE_BYTES) {
    return [blob];
  }

  const AudioCtx =
    typeof window !== "undefined"
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;

  if (!AudioCtx) {
    throw new Error("This browser cannot split long audio recordings for transcription.");
  }

  const ctx = new AudioCtx();
  try {
    const rawBuffer = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(rawBuffer.slice(0));
    const mono16k = resampleMono(decoded, TRANSCRIBE_CHUNK_SAMPLE_RATE);
    const windows = computeAudioChunkWindows(
      mono16k.length,
      TRANSCRIBE_CHUNK_SAMPLE_RATE,
      TRANSCRIBE_CHUNK_SECONDS,
      TRANSCRIBE_CHUNK_OVERLAP_SECONDS,
    );

    if (windows.length === 0) return [];

    return windows.map(({ startSample, endSample }) =>
      encodeMonoWav16([mono16k.subarray(startSample, endSample)], TRANSCRIBE_CHUNK_SAMPLE_RATE),
    );
  } finally {
    void ctx.close().catch(() => {});
  }
}

async function transcribeSingleChunk(
  chunkBlob: Blob,
  tokenRef: { token: string },
  options?: { signal?: AbortSignal; prompt?: string },
): Promise<string> {
  if (options?.signal?.aborted) {
    throw new DOMException("Transcription aborted", "AbortError");
  }

  const audioBase64 = await blobToBase64(chunkBlob);
  if (!audioBase64) return "";

  const mimeType = normalizeTranscribeAudioMime(chunkBlob.type);
  const requestBody: { audioBase64: string; mimeType: string; prompt?: string } = {
    audioBase64,
    mimeType,
  };
  if (options?.prompt && options.prompt.trim()) {
    requestBody.prompt = options.prompt.trim().slice(0, 240);
  }

  let lastError: Error | null = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (options?.signal?.aborted) {
      throw new DOMException("Transcription aborted", "AbortError");
    }

    try {
      let result = await postEncryptedCompanionRequest(
        TRANSCRIBE_ENDPOINT,
        tokenRef.token,
        requestBody,
        options?.signal,
      );

      // If the access token expired right before or during a long upload, refresh once and retry
      if (result.response.status === 401) {
        const sessionErr = result.response.headers.get("X-PV-Session-Error") || "";
        if (sessionErr !== "SESSION_HIJACK_DETECTED" && sessionErr !== "SESSION_REVOKED") {
          const refreshed = await resolveTranscribeToken(true);
          if (refreshed && refreshed !== tokenRef.token) {
            tokenRef.token = refreshed;
            result = await postEncryptedCompanionRequest(
              TRANSCRIBE_ENDPOINT,
              tokenRef.token,
              requestBody,
              options?.signal,
            );
          }
        }
      }

      const { response: res, transportKey, envelope } = result;
      const payload = (await res.json().catch(() => ({}))) as {
        text?: string;
        encryptedFrame?: string;
        error?: string;
      };

      if (!res.ok) {
        const err = new Error(payload.error || "Failed to transcribe voice note.");
        // Retry once on transient 5xx / 429 failures
        if ((res.status >= 500 || res.status === 429) && attempt === 0) {
          lastError = err;
          await new Promise((r) => setTimeout(r, 600));
          continue;
        }
        throw err;
      }

      if (payload.encryptedFrame) {
        const decryptedJson = await decryptStreamChunk(
          transportKey,
          envelope.ts,
          0,
          payload.encryptedFrame,
        );
        const parsed = JSON.parse(decryptedJson) as { text?: string };
        return sanitizeTranscribedText(parsed.text ?? "");
      }

      return sanitizeTranscribedText(payload.text ?? "");
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") throw err;
      lastError = err instanceof Error ? err : new Error("Failed to transcribe voice note.");
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error("Failed to transcribe voice note.");
}

/**
 * Pre-warms the post-quantum hybrid transport public key for `/api/voice-transcribe`
 * so transcription starts immediately with zero handshake latency.
 */
export function prewarmVoiceTranscriptionTransport(): void {
  void prewarmCompanionTransportKey(TRANSCRIBE_ENDPOINT);
}

/**
 * Encrypts a user-recorded voice audio blob inside post-quantum hybrid transport
 * envelopes (ML-KEM-1024 + ECDH P-256) and transcribes it via `/api/voice-transcribe`.
 * Automatically splits long recordings into overlapping 16 kHz mono WAV chunks processed
 * in parallel and stitched cleanly so long voice notes transcribe quickly and reliably.
 */
export async function transcribeVoiceAudioBlob(
  blob: Blob,
  options?: TranscribeVoiceOptions,
): Promise<string> {
  if (!blob || blob.size === 0) return "";
  if (typeof navigator !== "undefined" && !navigator.onLine) return "";
  if (blob.size > MAX_CLIENT_TRANSCRIBE_AUDIO_BYTES) {
    throw new Error("Voice recording is too large to transcribe (25 MB max).");
  }

  const token = await resolveTranscribeToken(false);
  if (!token) {
    throw new Error("Please sign in again to transcribe voice notes.");
  }

  // Ensure the PQC key is warmed once before parallel chunks fire
  await prewarmCompanionTransportKey(TRANSCRIBE_ENDPOINT).catch(() => {});

  const chunks = await prepareAudioChunksForTranscription(blob);
  if (chunks.length === 0) return "";

  const tokenRef = { token };
  const total = chunks.length;
  let completed = 0;
  options?.onProgress?.(0, total);

  if (total === 1) {
    const singleText = await transcribeSingleChunk(chunks[0], tokenRef, {
      signal: options?.signal,
      prompt: options?.prompt,
    });
    options?.onProgress?.(1, 1);
    return singleText;
  }

  const chunkTranscripts = new Array<string>(total).fill("");
  let nextIndex = 0;
  let firstError: Error | null = null;

  const worker = async () => {
    while (true) {
      if (options?.signal?.aborted) return;
      const idx = nextIndex++;
      if (idx >= total) return;

      try {
        chunkTranscripts[idx] = await transcribeSingleChunk(chunks[idx], tokenRef, {
          signal: options?.signal,
          prompt: idx === 0 ? options?.prompt : undefined,
        });
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") throw err;
        if (!firstError) {
          firstError = err instanceof Error ? err : new Error("Failed to transcribe audio chunk.");
        }
      } finally {
        completed += 1;
        options?.onProgress?.(completed, total);
      }
    }
  };

  const workerCount = Math.min(CHUNK_CONCURRENCY, total);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (options?.signal?.aborted) {
    throw new DOMException("Transcription aborted", "AbortError");
  }

  const stitched = stitchTranscriptChunks(chunkTranscripts);
  if (!stitched && firstError) {
    throw firstError;
  }
  return stitched;
}

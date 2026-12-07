import { supabase } from "@/integrations/supabase/client";
import { decryptStreamChunk, postEncryptedCompanionRequest } from "@/lib/companion-transport";
import {
  MAX_TRANSCRIBE_AUDIO_BYTES,
  normalizeTranscribeAudioMime,
  sanitizeTranscribedText,
} from "@/lib/voice-transcription-utils";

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

/**
 * Encrypts a user-recorded voice audio blob inside a post-quantum hybrid transport
 * envelope (ML-KEM-1024 + ECDH P-256) and transcribes it via `/api/voice-transcribe`.
 * Never blocks or throws when offline; returns an empty string if silent or skipped.
 */
export async function transcribeVoiceAudioBlob(blob: Blob): Promise<string> {
  if (!blob || blob.size === 0) return "";
  if (typeof navigator !== "undefined" && !navigator.onLine) return "";
  if (blob.size > MAX_TRANSCRIBE_AUDIO_BYTES) return "";

  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData.session?.access_token ?? "";
  if (!token) return "";

  const [audioBase64] = await Promise.all([blobToBase64(blob)]);
  if (!audioBase64) return "";

  const mimeType = normalizeTranscribeAudioMime(blob.type);

  const {
    response: res,
    transportKey,
    envelope,
  } = await postEncryptedCompanionRequest("/api/voice-transcribe", token, {
    audioBase64,
    mimeType,
  });

  const payload = (await res.json().catch(() => ({}))) as {
    text?: string;
    encryptedFrame?: string;
    error?: string;
  };

  if (!res.ok) {
    throw new Error(payload.error || "Failed to transcribe voice note.");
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
}

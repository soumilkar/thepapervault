export const ALLOWED_TRANSCRIBE_AUDIO_MIMES = [
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
  "audio/flac",
  "audio/m4a",
] as const;

export type TranscribeAudioMime = (typeof ALLOWED_TRANSCRIBE_AUDIO_MIMES)[number];

export const MAX_TRANSCRIBE_AUDIO_BYTES = 12 * 1024 * 1024; // 12 MB raw audio (~16 MB base64)

const MIME_SET = new Set<string>(ALLOWED_TRANSCRIBE_AUDIO_MIMES);

const SILENCE_PHANTOM_PHRASES = new Set([
  "thank you",
  "thank you.",
  "thanks for watching",
  "thanks for watching.",
  "thank you for watching",
  "thank you for watching.",
  "bye",
  "bye.",
  "you",
  ".",
  "...",
]);

export function normalizeTranscribeAudioMime(raw?: string | null): TranscribeAudioMime {
  if (!raw || typeof raw !== "string") return "audio/webm";
  const base = raw.split(";")[0].trim().toLowerCase();
  if (base === "audio/x-wav" || base === "audio/wave") return "audio/wav";
  if (base === "audio/x-m4a" || base === "audio/aac") return "audio/mp4";
  if (base === "audio/mp3") return "audio/mpeg";
  if (MIME_SET.has(base)) return base as TranscribeAudioMime;
  return "audio/webm";
}

export function extensionForAudioMime(mime: string): string {
  switch (normalizeTranscribeAudioMime(mime)) {
    case "audio/ogg":
      return "ogg";
    case "audio/mp4":
    case "audio/m4a":
      return "m4a";
    case "audio/mpeg":
      return "mp3";
    case "audio/wav":
      return "wav";
    case "audio/flac":
      return "flac";
    case "audio/webm":
    default:
      return "webm";
  }
}

export function sanitizeTranscribedText(raw: string): string {
  if (!raw || typeof raw !== "string") return "";
  // Remove NUL and control characters while keeping tabs and newlines
  let cleaned = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
      cleaned += raw[i];
    }
  }
  return cleaned
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export interface WhisperVerboseSegment {
  text?: string;
  no_speech_prob?: number;
  avg_logprob?: number;
}

export interface WhisperTranscriptionResponse {
  text?: string;
  segments?: WhisperVerboseSegment[];
}

/**
 * Extracts accurate speech text from Whisper verbose_json/json payloads while filtering
 * out common silence hallucinations (e.g., phantom "Thank you." on background noise).
 */
export function extractAccurateTranscript(payload: WhisperTranscriptionResponse): string {
  if (Array.isArray(payload.segments) && payload.segments.length > 0) {
    const kept: string[] = [];
    for (const seg of payload.segments) {
      const segText = sanitizeTranscribedText(seg?.text ?? "");
      if (!segText) continue;

      const noSpeech =
        typeof seg.no_speech_prob === "number" && Number.isFinite(seg.no_speech_prob)
          ? seg.no_speech_prob
          : 0;
      const avgLogProb =
        typeof seg.avg_logprob === "number" && Number.isFinite(seg.avg_logprob)
          ? seg.avg_logprob
          : 0;

      // Drop pure-silence hallucinations
      if (noSpeech >= 0.92) continue;
      if (noSpeech >= 0.8 && avgLogProb < -0.5) continue;
      if (noSpeech >= 0.6 && SILENCE_PHANTOM_PHRASES.has(segText.toLowerCase())) continue;

      kept.push(segText);
    }
    return sanitizeTranscribedText(kept.join(" "));
  }

  return sanitizeTranscribedText(payload.text ?? "");
}

/**
 * Cleanly appends transcribed speech to an existing note or diary body without
 * clobbering anything the user already typed.
 */
export function mergeTranscribedText(existing: string, transcript: string): string {
  const cleanTranscript = sanitizeTranscribedText(transcript);
  if (!cleanTranscript) return existing;
  if (!existing || !existing.trim()) return cleanTranscript;
  return `${existing.trimEnd()}\n\n${cleanTranscript}`;
}

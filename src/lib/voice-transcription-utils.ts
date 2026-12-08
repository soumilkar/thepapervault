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

export const MAX_TRANSCRIBE_AUDIO_BYTES = 12 * 1024 * 1024; // 12 MB per server request safety cap
export const MAX_CLIENT_TRANSCRIBE_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB client audio cap (chunked before upload)
export const MAX_SINGLE_SHOT_TRANSCRIBE_BYTES = 1_500_000; // ~1.5 MB raw => ~2.65 MB PQC-encrypted body (safely under Vercel 4.5 MB limit)
export const TRANSCRIBE_CHUNK_SAMPLE_RATE = 16_000; // Whisper native 16 kHz mono
export const TRANSCRIBE_CHUNK_SECONDS = 45; // 45s @ 16 kHz mono 16-bit PCM = 1.44 MB raw WAV
export const TRANSCRIBE_CHUNK_OVERLAP_SECONDS = 1.5; // 1.5s boundary overlap to preserve split words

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

export interface AudioChunkWindow {
  startSample: number;
  endSample: number;
}

/**
 * Splits a mono PCM buffer length into overlapping windows sized safely under serverless payload limits.
 */
export function computeAudioChunkWindows(
  totalSamples: number,
  sampleRate = TRANSCRIBE_CHUNK_SAMPLE_RATE,
  chunkSeconds = TRANSCRIBE_CHUNK_SECONDS,
  overlapSeconds = TRANSCRIBE_CHUNK_OVERLAP_SECONDS,
): AudioChunkWindow[] {
  if (!Number.isFinite(totalSamples) || totalSamples <= 0 || sampleRate <= 0) {
    return [];
  }
  const chunkSamples = Math.max(sampleRate, Math.round(chunkSeconds * sampleRate));
  const overlapSamples = Math.min(
    Math.floor(chunkSamples / 4),
    Math.max(0, Math.round(overlapSeconds * sampleRate)),
  );
  const stepSamples = Math.max(1, chunkSamples - overlapSamples);

  if (totalSamples <= chunkSamples) {
    return [{ startSample: 0, endSample: totalSamples }];
  }

  const windows: AudioChunkWindow[] = [];
  let start = 0;
  while (start < totalSamples) {
    const end = Math.min(totalSamples, start + chunkSamples);
    windows.push({ startSample: start, endSample: end });
    if (end >= totalSamples) break;
    start += stepSamples;
    // Avoid creating a tiny tail sliver that is almost entirely overlap
    if (totalSamples - start <= overlapSamples) break;
  }
  return windows;
}

function normalizeOverlapWord(word: string): string {
  return word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/**
 * Joins sequential chunk transcripts while deduplicating words repeated across overlapping audio boundaries.
 */
export function stitchTranscriptChunks(chunks: readonly string[]): string {
  let accWords: string[] = [];

  for (const rawChunk of chunks) {
    const clean = sanitizeTranscribedText(rawChunk);
    if (!clean) continue;
    const nextWords = clean.split(/\s+/).filter(Boolean);
    if (nextWords.length === 0) continue;

    if (accWords.length === 0) {
      accWords = nextWords;
      continue;
    }

    const maxOverlap = Math.min(12, accWords.length, nextWords.length);
    let bestOverlap = 0;

    for (let k = maxOverlap; k >= 1; k--) {
      let matches = true;
      for (let i = 0; i < k; i++) {
        const a = normalizeOverlapWord(accWords[accWords.length - k + i]);
        const b = normalizeOverlapWord(nextWords[i]);
        if (!a || a !== b) {
          matches = false;
          break;
        }
      }
      if (matches) {
        bestOverlap = k;
        break;
      }
    }

    accWords = accWords.concat(nextWords.slice(bestOverlap));
  }

  return sanitizeTranscribedText(accWords.join(" "));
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

/**
 * Replaces a previously-inserted trailing live transcript segment with updated live text
 * or the finalized Whisper transcript without duplicating words or clobbering earlier text.
 */
export function replaceLiveTranscriptSegment(
  currentText: string,
  previousLiveText: string,
  nextText: string,
): string {
  const prevClean = sanitizeTranscribedText(previousLiveText);
  const nextClean = sanitizeTranscribedText(nextText);

  let baseText = currentText || "";
  if (prevClean) {
    const trimmedCurrent = baseText.trimEnd();
    if (trimmedCurrent === prevClean) {
      baseText = "";
    } else if (trimmedCurrent.endsWith(`\n\n${prevClean}`)) {
      baseText = trimmedCurrent.slice(0, trimmedCurrent.length - prevClean.length - 2);
    } else if (trimmedCurrent.endsWith(`\n${prevClean}`)) {
      baseText = trimmedCurrent.slice(0, trimmedCurrent.length - prevClean.length - 1);
    } else if (trimmedCurrent.endsWith(prevClean)) {
      baseText = trimmedCurrent.slice(0, trimmedCurrent.length - prevClean.length).trimEnd();
    }
  }

  if (!nextClean) return baseText;
  return mergeTranscribedText(baseText, nextClean);
}

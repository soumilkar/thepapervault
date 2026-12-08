import { supabase } from "@/integrations/supabase/client";
import { decryptBytes, encryptBlob } from "@/lib/crypto";
import {
  fetchStorageBytesWithOfflineCache,
  peekDecryptedMediaUrl,
  setDecryptedMediaUrl,
} from "@/lib/offline-supabase";

export type VoiceNoteAttachment = {
  id: string;
  path: string;
  iv: string;
  mime: string;
  durationMs: number;
  createdAt: string;
};

export type EncryptedVoiceSegment = {
  ct: ArrayBuffer;
  iv: string;
  mime: string;
  durationMs: number;
};

export type EncryptedVoiceDraftRecord = {
  id: string;
  userId: string;
  segments: EncryptedVoiceSegment[];
  totalDurationMs: number;
  updatedAt: number;
};

export const VOICE_MEDIA_BUCKET = "media";
export const MAX_VOICE_BYTES = 18 * 1024 * 1024; // 18 MB (under 20 MB proxy limit)

const VOICE_DRAFTS_DB_NAME = "papervault_voice_drafts_v1";
const VOICE_DRAFTS_DB_VERSION = 1;
const VOICE_DRAFTS_STORE = "voice_drafts";

const SAFE_AUDIO_BASE_MIMES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/aac",
]);

let voiceDbPromise: Promise<IDBDatabase> | null = null;

function openVoiceDraftsDB(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB unavailable"));
  }
  if (voiceDbPromise) return voiceDbPromise;

  voiceDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(VOICE_DRAFTS_DB_NAME, VOICE_DRAFTS_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(VOICE_DRAFTS_STORE)) {
        db.createObjectStore(VOICE_DRAFTS_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      voiceDbPromise = null;
      reject(req.error);
    };
  });

  return voiceDbPromise;
}

export function sanitizeAudioMime(rawMime?: string | null): string {
  if (!rawMime || typeof rawMime !== "string") return "audio/webm";
  const base = rawMime.split(";")[0].trim().toLowerCase();
  if (SAFE_AUDIO_BASE_MIMES.has(base)) {
    return base === "audio/x-wav" ? "audio/wav" : base;
  }
  return "audio/webm";
}

export function normalizeVoiceNotes(raw: unknown): VoiceNoteAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: VoiceNoteAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (
      typeof r.id === "string" &&
      r.id &&
      typeof r.path === "string" &&
      r.path &&
      typeof r.iv === "string" &&
      r.iv
    ) {
      out.push({
        id: r.id,
        path: r.path,
        iv: r.iv,
        mime: sanitizeAudioMime(typeof r.mime === "string" ? r.mime : undefined),
        durationMs:
          typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs >= 0
            ? Math.round(r.durationMs)
            : 0,
        createdAt: typeof r.createdAt === "string" && r.createdAt ? r.createdAt : "",
      });
    }
  }
  return out;
}

export function pickSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4;codecs=mp4a.40.2",
    "audio/mp4",
    "audio/ogg;codecs=opus",
    "audio/ogg",
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // continue
    }
  }
  return "";
}

export function formatVoiceDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function buildDraftKey(userId: string, draftScope: string): string {
  return `${userId}:${draftScope}`;
}

export async function encryptVoiceSegment(
  vaultKey: CryptoKey,
  blob: Blob,
  durationMs: number,
): Promise<EncryptedVoiceSegment> {
  const { blob: encBlob, iv, mime } = await encryptBlob(vaultKey, blob);
  const ct = await encBlob.arrayBuffer();
  return {
    ct,
    iv,
    mime: sanitizeAudioMime(mime || blob.type),
    durationMs: Math.max(0, Math.round(durationMs)),
  };
}

export async function writeEncryptedVoiceDraft(
  userId: string,
  draftScope: string,
  segments: EncryptedVoiceSegment[],
): Promise<void> {
  if (!userId || !draftScope) return;
  if (segments.length === 0) {
    await deleteEncryptedVoiceDraft(userId, draftScope);
    return;
  }
  const db = await openVoiceDraftsDB();
  const totalDurationMs = segments.reduce((sum, s) => sum + (s.durationMs || 0), 0);
  const record: EncryptedVoiceDraftRecord = {
    id: buildDraftKey(userId, draftScope),
    userId,
    segments,
    totalDurationMs,
    updatedAt: Date.now(),
  };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(VOICE_DRAFTS_STORE, "readwrite");
    tx.objectStore(VOICE_DRAFTS_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function readEncryptedVoiceDraft(
  userId: string,
  draftScope: string,
): Promise<EncryptedVoiceDraftRecord | null> {
  if (!userId || !draftScope) return null;
  try {
    const db = await openVoiceDraftsDB();
    return await new Promise<EncryptedVoiceDraftRecord | null>((resolve, reject) => {
      const tx = db.transaction(VOICE_DRAFTS_STORE, "readonly");
      const req = tx.objectStore(VOICE_DRAFTS_STORE).get(buildDraftKey(userId, draftScope));
      req.onsuccess = () => {
        const res = req.result as EncryptedVoiceDraftRecord | undefined;
        if (!res || !Array.isArray(res.segments) || res.segments.length === 0) {
          resolve(null);
          return;
        }
        resolve(res);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function decryptVoiceSegments(
  vaultKey: CryptoKey,
  segments: EncryptedVoiceSegment[],
): Promise<{ blob: Blob; durationMs: number; encrypted: EncryptedVoiceSegment }[]> {
  const out: { blob: Blob; durationMs: number; encrypted: EncryptedVoiceSegment }[] = [];
  for (const seg of segments) {
    if (!seg?.ct || !seg.iv) continue;
    const pt = await decryptBytes(vaultKey, seg.ct, seg.iv);
    out.push({
      blob: new Blob([pt], { type: sanitizeAudioMime(seg.mime) }),
      durationMs: Math.max(0, Math.round(seg.durationMs || 0)),
      encrypted: seg,
    });
  }
  return out;
}

export async function deleteEncryptedVoiceDraft(userId: string, draftScope: string): Promise<void> {
  if (!userId || !draftScope) return;
  try {
    const db = await openVoiceDraftsDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(VOICE_DRAFTS_STORE, "readwrite");
      tx.objectStore(VOICE_DRAFTS_STORE).delete(buildDraftKey(userId, draftScope));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore cleanup failures
  }
}

export async function clearAllEncryptedVoiceDrafts(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const db = await openVoiceDraftsDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(VOICE_DRAFTS_STORE, "readwrite");
      tx.objectStore(VOICE_DRAFTS_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore cleanup failures
  }
}

export function resampleMono(audioBuffer: AudioBuffer, targetRate: number): Float32Array {
  const numChannels = audioBuffer.numberOfChannels;
  const srcLen = audioBuffer.length;
  const srcRate = audioBuffer.sampleRate;

  // Mix down to mono first
  const mono = new Float32Array(srcLen);
  for (let ch = 0; ch < numChannels; ch++) {
    const data = audioBuffer.getChannelData(ch);
    const scale = 1 / numChannels;
    for (let i = 0; i < srcLen; i++) {
      mono[i] += data[i] * scale;
    }
  }

  if (srcRate === targetRate) return mono;

  const ratio = srcRate / targetRate;
  const outLen = Math.max(1, Math.round(srcLen / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcIdx = i * ratio;
    const idx0 = Math.floor(srcIdx);
    const idx1 = Math.min(idx0 + 1, srcLen - 1);
    const frac = srcIdx - idx0;
    out[i] = mono[idx0] * (1 - frac) + mono[idx1] * frac;
  }
  return out;
}

export function encodeMonoWav16(chunks: Float32Array[], sampleRate: number): Blob {
  let totalSamples = 0;
  for (const c of chunks) totalSamples += c.length;

  const dataByteLength = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataByteLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeStr(36, "data");
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const sample = Math.max(-1, Math.min(1, chunk[i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([buffer], { type: "audio/wav" });
}

export async function combineVoiceSegments(
  segments: { blob: Blob; durationMs: number }[],
): Promise<{ blob: Blob; mime: string; durationMs: number }> {
  const nonEmpty = segments.filter((s) => s.blob && s.blob.size > 0);
  if (nonEmpty.length === 0) {
    throw new Error("No recorded audio found");
  }

  // Single segment: preserve native compressed container (WebM/Opus or MP4/AAC) directly
  if (nonEmpty.length === 1) {
    const only = nonEmpty[0];
    return {
      blob: only.blob,
      mime: sanitizeAudioMime(only.blob.type),
      durationMs: Math.max(0, Math.round(only.durationMs)),
    };
  }

  // Multi-segment (paused & resumed): decode and stitch cleanly into a single seekable WAV
  const totalEstDurationMs = nonEmpty.reduce((sum, s) => sum + s.durationMs, 0);
  const targetRate = totalEstDurationMs > 480_000 ? 11025 : 16000;

  const AudioCtx =
    typeof window !== "undefined"
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;

  if (!AudioCtx) {
    const fallbackMime = sanitizeAudioMime(nonEmpty[0].blob.type);
    return {
      blob: new Blob(
        nonEmpty.map((s) => s.blob),
        { type: fallbackMime },
      ),
      mime: fallbackMime,
      durationMs: Math.max(0, Math.round(totalEstDurationMs)),
    };
  }

  const ctx = new AudioCtx();
  try {
    const pcmChunks: Float32Array[] = [];
    let totalSamples = 0;

    for (const seg of nonEmpty) {
      try {
        const arrBuf = await seg.blob.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arrBuf.slice(0));
        const resampled = resampleMono(decoded, targetRate);
        pcmChunks.push(resampled);
        totalSamples += resampled.length;
      } catch {
        // Skip unreadable tiny tail chunks gracefully
      }
    }

    if (pcmChunks.length === 0) {
      const largest = [...nonEmpty].sort((a, b) => b.blob.size - a.blob.size)[0];
      return {
        blob: largest.blob,
        mime: sanitizeAudioMime(largest.blob.type),
        durationMs: Math.max(0, Math.round(totalEstDurationMs)),
      };
    }

    const wavBlob = encodeMonoWav16(pcmChunks, targetRate);
    const exactDurationMs = Math.round((totalSamples / targetRate) * 1000);
    return {
      blob: wavBlob,
      mime: "audio/wav",
      durationMs: exactDurationMs > 0 ? exactDurationMs : Math.round(totalEstDurationMs),
    };
  } finally {
    void ctx.close().catch(() => {});
  }
}

export async function uploadEncryptedVoiceNote(
  userId: string,
  vaultKey: CryptoKey,
  audioBlob: Blob,
  durationMs: number,
): Promise<VoiceNoteAttachment> {
  if (!audioBlob || audioBlob.size === 0) {
    throw new Error("Voice recording is empty");
  }
  if (audioBlob.size > MAX_VOICE_BYTES) {
    throw new Error("Voice recording exceeds the 18 MB limit");
  }

  const id = crypto.randomUUID();
  const path = `${userId}/voice/${id}.bin`;
  const safeMime = sanitizeAudioMime(audioBlob.type);
  const { blob: encBlob, iv } = await encryptBlob(vaultKey, audioBlob);

  const { error } = await supabase.storage
    .from(VOICE_MEDIA_BUCKET)
    .upload(path, encBlob, { contentType: "application/octet-stream" });
  if (error) throw error;

  // Warm the in-memory decrypted URL cache immediately for instant local playback
  const localUrl = URL.createObjectURL(new Blob([audioBlob], { type: safeMime }));
  setDecryptedMediaUrl(VOICE_MEDIA_BUCKET, path, iv, localUrl);

  return {
    id,
    path,
    iv,
    mime: safeMime,
    durationMs: Math.max(0, Math.round(durationMs)),
    createdAt: new Date().toISOString(),
  };
}

export async function loadDecryptedVoiceNoteBlob(
  attachment: VoiceNoteAttachment,
  vaultKey: CryptoKey,
): Promise<Blob | null> {
  const safeMime = sanitizeAudioMime(attachment.mime);
  const cachedUrl = peekDecryptedMediaUrl(VOICE_MEDIA_BUCKET, attachment.path, attachment.iv);
  if (cachedUrl) {
    try {
      const res = await fetch(cachedUrl);
      if (res.ok) {
        const cachedBlob = await res.blob();
        if (cachedBlob.size > 0) {
          return cachedBlob.type ? cachedBlob : new Blob([cachedBlob], { type: safeMime });
        }
      }
    } catch {
      // Fall through to storage fetch + decrypt
    }
  }

  const { data: signed } = await supabase.storage
    .from(VOICE_MEDIA_BUCKET)
    .createSignedUrl(attachment.path, 60 * 60);

  const encBytes = await fetchStorageBytesWithOfflineCache(
    VOICE_MEDIA_BUCKET,
    attachment.path,
    signed?.signedUrl,
  );
  if (!encBytes) return null;

  const plainBytes = await decryptBytes(vaultKey, encBytes, attachment.iv);
  const blob = new Blob([plainBytes], { type: safeMime });
  if (!cachedUrl) {
    const objectUrl = URL.createObjectURL(blob);
    setDecryptedMediaUrl(VOICE_MEDIA_BUCKET, attachment.path, attachment.iv, objectUrl);
  }
  return blob;
}

export async function loadDecryptedVoiceNoteUrl(
  attachment: VoiceNoteAttachment,
  vaultKey: CryptoKey,
): Promise<string | null> {
  const cached = peekDecryptedMediaUrl(VOICE_MEDIA_BUCKET, attachment.path, attachment.iv);
  if (cached) return cached;

  const blob = await loadDecryptedVoiceNoteBlob(attachment, vaultKey);
  if (!blob) return null;

  const existing = peekDecryptedMediaUrl(VOICE_MEDIA_BUCKET, attachment.path, attachment.iv);
  if (existing) return existing;

  const objectUrl = URL.createObjectURL(blob);
  setDecryptedMediaUrl(VOICE_MEDIA_BUCKET, attachment.path, attachment.iv, objectUrl);
  return objectUrl;
}

export async function deleteUploadedVoiceNotes(attachments: VoiceNoteAttachment[]): Promise<void> {
  const paths = attachments.map((a) => a.path).filter(Boolean);
  if (paths.length === 0) return;
  try {
    await supabase.storage.from(VOICE_MEDIA_BUCKET).remove(paths);
  } catch {
    // non-blocking cleanup
  }
}

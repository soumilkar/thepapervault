import { useCallback, useEffect, useRef, useState } from "react";
import { Captions, CaptionsOff, Check, Loader2, Mic, Pause, Play, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  combineVoiceSegments,
  decryptVoiceSegments,
  deleteEncryptedVoiceDraft,
  encryptVoiceSegment,
  formatVoiceDuration,
  pickSupportedAudioMimeType,
  readEncryptedVoiceDraft,
  uploadEncryptedVoiceNote,
  writeEncryptedVoiceDraft,
  type EncryptedVoiceSegment,
  type VoiceNoteAttachment,
} from "@/lib/voice-notes";
import {
  prewarmVoiceTranscriptionTransport,
  transcribeVoiceAudioBlob,
} from "@/lib/voice-transcription";
import {
  MAX_SINGLE_SHOT_TRANSCRIBE_BYTES,
  sanitizeTranscribedText,
} from "@/lib/voice-transcription-utils";
import { useVoiceAutoTranscribePref } from "@/lib/voice-transcription-pref";
import { VAULT_LOCKED_EVENT } from "@/lib/vault";

type LocalSegment = {
  blob: Blob;
  durationMs: number;
  encrypted: EncryptedVoiceSegment;
};

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionEventLike {
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike | undefined;
  };
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionInstance {
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionInstance;

function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function createVoiceMediaRecorder(stream: MediaStream, mimeType: string): MediaRecorder {
  const voiceBitrate = 32_000; // Crisp speech (~240 KB/min) for much faster uploads and transcription
  if (mimeType) {
    try {
      return new MediaRecorder(stream, { mimeType, audioBitsPerSecond: voiceBitrate });
    } catch {
      try {
        return new MediaRecorder(stream, { mimeType });
      } catch {
        // fall through to browser default
      }
    }
  }
  try {
    return new MediaRecorder(stream, { audioBitsPerSecond: voiceBitrate });
  } catch {
    return new MediaRecorder(stream);
  }
}

export type VoiceRecorderStatus = "idle" | "recording" | "paused" | "saving";

export type VoiceSaveResult = {
  attachment: VoiceNoteAttachment;
  transcript: string;
  replacedLiveTranscript: string;
};

export type VoiceTranscribeProgress = {
  done: number;
  total: number;
};

export type VoiceRecorderController = {
  status: VoiceRecorderStatus;
  elapsedMs: number;
  levels: number[];
  previewPlaying: boolean;
  previewLoading: boolean;
  hasDraft: boolean;
  autoTranscribe: boolean;
  liveTranscript: string;
  transcribeProgress: VoiceTranscribeProgress | null;
  setAutoTranscribe: (enabled: boolean) => void;
  toggleAutoTranscribe: () => void;
  toggleMic: () => void;
  pause: () => void;
  resume: () => void;
  togglePreview: () => void;
  finishAndSave: () => Promise<VoiceSaveResult | null>;
  discard: () => Promise<void>;
};

const BAR_HEIGHT_CLASSES = ["h-1.5", "h-2.5", "h-3.5", "h-4", "h-5"] as const;
const IDLE_LEVELS = [0, 0, 0, 0, 0];

export function useVoiceNoteRecorder({
  userId,
  draftScope,
  vaultKey,
  enabled = true,
  onUploaded,
  onLiveTranscript,
}: {
  userId: string;
  draftScope: string;
  vaultKey: CryptoKey | null;
  enabled?: boolean;
  onUploaded?: (
    attachment: VoiceNoteAttachment,
    transcript: string,
    replacedLiveTranscript: string,
  ) => void;
  onLiveTranscript?: (liveText: string) => void;
}): VoiceRecorderController {
  const [status, setStatus] = useState<VoiceRecorderStatus>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [levels, setLevels] = useState<number[]>(IDLE_LEVELS);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [liveTranscript, setLiveTranscript] = useState("");
  const [transcribeProgress, setTranscribeProgress] = useState<VoiceTranscribeProgress | null>(
    null,
  );
  const [autoTranscribe, setAutoTranscribePref] = useVoiceAutoTranscribePref();
  const autoTranscribeRef = useRef(autoTranscribe);
  autoTranscribeRef.current = autoTranscribe;

  const segmentsRef = useRef<LocalSegment[]>([]);
  const baseDurationMsRef = useRef(0);
  const statusRef = useRef<VoiceRecorderStatus>("idle");
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const activeChunksRef = useRef<Blob[]>([]);
  const activeMimeRef = useRef<string>("audio/webm");
  const segmentStartTsRef = useRef<number>(0);

  const timerIntervalRef = useRef<number | null>(null);
  const autosaveIntervalRef = useRef<number | null>(null);
  const levelRafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  // Live word-by-word transcription state (strictly disabled when autoTranscribe is Off)
  const speechRecRef = useRef<SpeechRecognitionInstance | null>(null);
  const speechRestartTimeoutRef = useRef<number | null>(null);
  const rollingPreviewIntervalRef = useRef<number | null>(null);
  const rollingPreviewInFlightRef = useRef(false);
  const liveCommittedRef = useRef("");
  const liveSessionFinalRef = useRef("");
  const liveInterimRef = useRef("");
  const liveTranscriptRef = useRef("");

  const mountedRef = useRef(true);
  const isStartingRef = useRef(false);
  const recordingRequestIdRef = useRef(0);

  const scopeRef = useRef({ userId, draftScope, vaultKey });
  scopeRef.current = { userId, draftScope, vaultKey };

  const onUploadedRef = useRef(onUploaded);
  onUploadedRef.current = onUploaded;

  const onLiveTranscriptRef = useRef(onLiveTranscript);
  onLiveTranscriptRef.current = onLiveTranscript;

  const setStatusSync = useCallback((next: VoiceRecorderStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const emitLiveTranscript = useCallback((rawText: string) => {
    const clean = sanitizeTranscribedText(rawText);
    if (clean === liveTranscriptRef.current) return;
    liveTranscriptRef.current = clean;
    setLiveTranscript(clean);
    onLiveTranscriptRef.current?.(clean);
  }, []);

  const clearLiveTranscript = useCallback((notifyParent = true) => {
    liveCommittedRef.current = "";
    liveSessionFinalRef.current = "";
    liveInterimRef.current = "";
    const hadText = liveTranscriptRef.current.length > 0;
    liveTranscriptRef.current = "";
    setLiveTranscript("");
    if (notifyParent && hadText) {
      onLiveTranscriptRef.current?.("");
    }
  }, []);

  const stopLiveRecognition = useCallback(
    (commitPending = false) => {
      if (speechRestartTimeoutRef.current !== null) {
        window.clearTimeout(speechRestartTimeoutRef.current);
        speechRestartTimeoutRef.current = null;
      }
      if (rollingPreviewIntervalRef.current !== null) {
        window.clearInterval(rollingPreviewIntervalRef.current);
        rollingPreviewIntervalRef.current = null;
      }

      const rec = speechRecRef.current;
      speechRecRef.current = null;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          rec.stop();
        } catch {
          try {
            rec.abort();
          } catch {
            // ignore
          }
        }
      }

      if (commitPending) {
        const merged = sanitizeTranscribedText(
          [liveCommittedRef.current, liveSessionFinalRef.current, liveInterimRef.current]
            .filter(Boolean)
            .join(" "),
        );
        liveCommittedRef.current = merged;
        liveSessionFinalRef.current = "";
        liveInterimRef.current = "";
        if (merged) {
          emitLiveTranscript(merged);
        }
      } else {
        liveSessionFinalRef.current = "";
        liveInterimRef.current = "";
      }
    },
    [emitLiveTranscript],
  );

  const startLiveRecognition = useCallback(() => {
    // Privacy invariant: NEVER capture or stream speech text when autoTranscribe is Off
    if (!autoTranscribeRef.current || statusRef.current !== "recording") return;
    stopLiveRecognition(false);

    const SpeechCtor = getSpeechRecognitionCtor();
    if (SpeechCtor) {
      const launchSession = () => {
        if (
          !mountedRef.current ||
          statusRef.current !== "recording" ||
          !autoTranscribeRef.current
        ) {
          return;
        }
        try {
          const rec = new SpeechCtor();
          rec.continuous = true;
          rec.interimResults = true;
          rec.maxAlternatives = 1;
          if (typeof navigator !== "undefined" && navigator.language) {
            rec.lang = navigator.language;
          }

          liveSessionFinalRef.current = "";
          liveInterimRef.current = "";
          let fatalError = false;

          rec.onresult = (ev) => {
            if (!autoTranscribeRef.current || statusRef.current !== "recording") return;
            const finals: string[] = [];
            const interims: string[] = [];
            const results = ev.results;
            for (let i = 0; i < results.length; i++) {
              const res = results[i];
              const transcript = res?.[0]?.transcript?.trim();
              if (!transcript) continue;
              if (res.isFinal) {
                finals.push(transcript);
              } else {
                interims.push(transcript);
              }
            }
            liveSessionFinalRef.current = finals.join(" ");
            liveInterimRef.current = interims.join(" ");
            const combined = [
              liveCommittedRef.current,
              liveSessionFinalRef.current,
              liveInterimRef.current,
            ]
              .filter(Boolean)
              .join(" ");
            emitLiveTranscript(combined);
          };

          rec.onerror = (ev) => {
            const code = ev?.error || "";
            if (
              code === "not-allowed" ||
              code === "service-not-allowed" ||
              code === "audio-capture" ||
              code === "language-not-supported"
            ) {
              fatalError = true;
            }
          };

          rec.onend = () => {
            if (speechRecRef.current === rec) {
              speechRecRef.current = null;
            }
            // Preserve finalized text from this Web Speech session across automatic restarts
            const merged = sanitizeTranscribedText(
              [liveCommittedRef.current, liveSessionFinalRef.current].filter(Boolean).join(" "),
            );
            liveCommittedRef.current = merged;
            liveSessionFinalRef.current = "";
            liveInterimRef.current = "";

            if (
              !fatalError &&
              mountedRef.current &&
              statusRef.current === "recording" &&
              autoTranscribeRef.current
            ) {
              speechRestartTimeoutRef.current = window.setTimeout(() => {
                speechRestartTimeoutRef.current = null;
                launchSession();
              }, 140);
            }
          };

          speechRecRef.current = rec;
          rec.start();
        } catch {
          speechRecRef.current = null;
        }
      };

      launchSession();
      return;
    }

    // Fallback for browsers without Web Speech API (e.g. Firefox): periodic encrypted Whisper preview while speaking
    rollingPreviewIntervalRef.current = window.setInterval(() => {
      if (
        !mountedRef.current ||
        statusRef.current !== "recording" ||
        !autoTranscribeRef.current ||
        rollingPreviewInFlightRef.current ||
        (typeof navigator !== "undefined" && !navigator.onLine)
      ) {
        return;
      }
      const chunks = activeChunksRef.current;
      if (chunks.length === 0) return;
      const snapBlob = new Blob(chunks, { type: activeMimeRef.current });
      if (snapBlob.size < 4000 || snapBlob.size > MAX_SINGLE_SHOT_TRANSCRIBE_BYTES) return;

      rollingPreviewInFlightRef.current = true;
      void transcribeVoiceAudioBlob(snapBlob)
        .then((partial) => {
          if (
            !mountedRef.current ||
            statusRef.current !== "recording" ||
            !autoTranscribeRef.current
          ) {
            return;
          }
          const combined = [liveCommittedRef.current, partial].filter(Boolean).join(" ");
          if (combined.trim()) {
            emitLiveTranscript(combined);
          }
        })
        .catch(() => {
          // Silent fallback: final save will transcribe full audio cleanly
        })
        .finally(() => {
          rollingPreviewInFlightRef.current = false;
        });
    }, 8000);
  }, [emitLiveTranscript, stopLiveRecognition]);

  const setAutoTranscribe = useCallback(
    (nextEnabled: boolean) => {
      autoTranscribeRef.current = nextEnabled;
      setAutoTranscribePref(nextEnabled);
      if (!nextEnabled) {
        stopLiveRecognition(false);
        clearLiveTranscript(true);
      } else {
        prewarmVoiceTranscriptionTransport();
        if (statusRef.current === "recording") {
          startLiveRecognition();
        }
      }
    },
    [clearLiveTranscript, setAutoTranscribePref, startLiveRecognition, stopLiveRecognition],
  );

  const toggleAutoTranscribe = useCallback(() => {
    setAutoTranscribe(!autoTranscribeRef.current);
  }, [setAutoTranscribe]);

  const stopPreviewAudio = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewPlaying(false);
    setPreviewLoading(false);
  }, []);

  const cleanupHardware = useCallback(() => {
    if (timerIntervalRef.current !== null) {
      window.clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    if (autosaveIntervalRef.current !== null) {
      window.clearInterval(autosaveIntervalRef.current);
      autosaveIntervalRef.current = null;
    }
    if (levelRafRef.current !== null) {
      window.cancelAnimationFrame(levelRafRef.current);
      levelRafRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        try {
          track.enabled = false;
          track.stop();
        } catch {
          // ignore
        }
      }
      mediaStreamRef.current = null;
    }
    setLevels(IDLE_LEVELS);
  }, []);

  const persistSnapshotToIndexedDB = useCallback(
    async (
      targetUserId: string,
      targetScope: string,
      targetKey: CryptoKey | null,
      inProgressBlob?: Blob | null,
      inProgressDurationMs = 0,
    ) => {
      if (!targetUserId || !targetScope || !targetKey) return;
      try {
        const encryptedList: EncryptedVoiceSegment[] = segmentsRef.current.map((s) => s.encrypted);
        if (inProgressBlob && inProgressBlob.size > 0) {
          const encSnap = await encryptVoiceSegment(
            targetKey,
            inProgressBlob,
            inProgressDurationMs,
          );
          encryptedList.push(encSnap);
        }
        await writeEncryptedVoiceDraft(targetUserId, targetScope, encryptedList);
      } catch {
        // Ignore IndexedDB quota/privacy errors
      }
    },
    [],
  );

  // Stop an active MediaRecorder cleanly, immediately release microphone hardware, encrypt segment, and persist to IndexedDB
  const stopActiveSegment = useCallback(async (): Promise<void> => {
    recordingRequestIdRef.current += 1;
    stopLiveRecognition(true);
    const rec = mediaRecorderRef.current;
    mediaRecorderRef.current = null;

    if (!rec) {
      cleanupHardware();
      return;
    }

    const { userId: uId, draftScope: scope, vaultKey: vKey } = scopeRef.current;
    const elapsedForSegment = Math.max(0, Date.now() - segmentStartTsRef.current);

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      rec.addEventListener("stop", done, { once: true });
      rec.addEventListener("error", done, { once: true });
      try {
        if (rec.state !== "inactive") {
          try {
            rec.requestData();
          } catch {
            // ignore
          }
          rec.stop();
        } else {
          done();
        }
      } catch {
        done();
      }
      window.setTimeout(done, 800);
    });

    cleanupHardware();

    const chunks = activeChunksRef.current;
    activeChunksRef.current = [];

    if (chunks.length > 0 && vKey) {
      const mime = activeMimeRef.current || chunks[0]?.type || "audio/webm";
      const segBlob = new Blob(chunks, { type: mime });
      if (segBlob.size > 0) {
        try {
          const encrypted = await encryptVoiceSegment(vKey, segBlob, elapsedForSegment);
          segmentsRef.current = [
            ...segmentsRef.current,
            { blob: segBlob, durationMs: elapsedForSegment, encrypted },
          ];
          const total = segmentsRef.current.reduce((sum, s) => sum + s.durationMs, 0);
          baseDurationMsRef.current = total;
          setElapsedMs(total);
          await writeEncryptedVoiceDraft(
            uId,
            scope,
            segmentsRef.current.map((s) => s.encrypted),
          );
        } catch {
          // keep whatever segments were already stored
        }
      }
    }
  }, [cleanupHardware, stopLiveRecognition]);

  // Restore any securely cached incomplete voice recording for the active (userId, draftScope)
  useEffect(() => {
    let cancelled = false;

    const resetAndHydrate = async () => {
      stopPreviewAudio();
      stopLiveRecognition(false);
      clearLiveTranscript(false);
      setTranscribeProgress(null);

      // If recording was running for a previous scope, finalize & cache it before switching
      if (mediaRecorderRef.current) {
        await stopActiveSegment();
      } else {
        cleanupHardware();
      }

      if (cancelled) return;

      segmentsRef.current = [];
      baseDurationMsRef.current = 0;
      setElapsedMs(0);
      setStatusSync("idle");

      if (!enabled || !userId || !draftScope || !vaultKey) return;

      try {
        const record = await readEncryptedVoiceDraft(userId, draftScope);
        if (cancelled || !record) return;
        const decrypted = await decryptVoiceSegments(vaultKey, record.segments);
        if (cancelled || decrypted.length === 0) return;

        segmentsRef.current = decrypted;
        const total = decrypted.reduce((sum, s) => sum + s.durationMs, 0);
        baseDurationMsRef.current = total;
        setElapsedMs(total);
        setStatusSync("paused");
      } catch {
        // Ignore unreadable draft (e.g. from different key)
      }
    };

    void resetAndHydrate();

    return () => {
      cancelled = true;
    };
  }, [
    userId,
    draftScope,
    vaultKey,
    enabled,
    stopPreviewAudio,
    stopLiveRecognition,
    clearLiveTranscript,
    stopActiveSegment,
    cleanupHardware,
    setStatusSync,
  ]);

  // Ensure microphone tracks are stopped and in-progress chunks cached if user navigates away or closes tab
  useEffect(() => {
    const flushOnHide = () => {
      if (statusRef.current !== "recording") return;
      const { userId: uId, draftScope: scope, vaultKey: vKey } = scopeRef.current;
      const chunks = activeChunksRef.current;
      if (chunks.length > 0 && vKey) {
        const mime = activeMimeRef.current || chunks[0]?.type || "audio/webm";
        const snap = new Blob(chunks, { type: mime });
        const segDur = Math.max(0, Date.now() - segmentStartTsRef.current);
        void persistSnapshotToIndexedDB(uId, scope, vKey, snap, segDur);
      }
    };

    const wipeOnVaultLock = () => {
      recordingRequestIdRef.current += 1;
      isStartingRef.current = false;
      stopPreviewAudio();
      stopLiveRecognition(false);
      clearLiveTranscript(false);
      setTranscribeProgress(null);
      if (mediaRecorderRef.current) {
        const rec = mediaRecorderRef.current;
        mediaRecorderRef.current = null;
        try {
          if (rec.state !== "inactive") rec.stop();
        } catch {
          // ignore
        }
      }
      cleanupHardware();
      activeChunksRef.current = [];
      segmentsRef.current = [];
      baseDurationMsRef.current = 0;
      setElapsedMs(0);
      setStatusSync("idle");
    };

    mountedRef.current = true;
    window.addEventListener("pagehide", flushOnHide);
    window.addEventListener(VAULT_LOCKED_EVENT, wipeOnVaultLock);
    return () => {
      mountedRef.current = false;
      recordingRequestIdRef.current += 1;
      isStartingRef.current = false;
      window.removeEventListener("pagehide", flushOnHide);
      window.removeEventListener(VAULT_LOCKED_EVENT, wipeOnVaultLock);
      flushOnHide();
      stopLiveRecognition(false);
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      mediaRecorderRef.current = null;
      cleanupHardware();
      stopPreviewAudio();
    };
  }, [
    cleanupHardware,
    clearLiveTranscript,
    persistSnapshotToIndexedDB,
    setStatusSync,
    stopLiveRecognition,
    stopPreviewAudio,
  ]);

  const startRecording = useCallback(async () => {
    // Strictly on-demand: only ever invoked from an explicit Mic button click.
    if (
      isStartingRef.current ||
      statusRef.current === "recording" ||
      statusRef.current === "saving"
    ) {
      return;
    }
    const { userId: uId, draftScope: scope, vaultKey: vKey } = scopeRef.current;
    if (!enabled || !vKey) {
      toast.error("Unlock your vault to record voice notes");
      return;
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      toast.error("Voice recording is not supported in this browser");
      return;
    }

    stopPreviewAudio();
    isStartingRef.current = true;
    const requestId = ++recordingRequestIdRef.current;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      // If user navigated away, switched entries, paused, or discarded while permission was pending, turn mic OFF immediately
      if (!mountedRef.current || requestId !== recordingRequestIdRef.current) {
        for (const track of stream.getTracks()) {
          try {
            track.enabled = false;
            track.stop();
          } catch {
            // ignore
          }
        }
        return;
      }

      mediaStreamRef.current = stream;

      const mimeType = pickSupportedAudioMimeType();
      const recorder = createVoiceMediaRecorder(stream, mimeType);

      activeMimeRef.current = recorder.mimeType || mimeType || "audio/webm";
      activeChunksRef.current = [];
      segmentStartTsRef.current = Date.now();
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          activeChunksRef.current.push(ev.data);
        }
      };

      // Live audio level meter (no inline styles, quantized to 5 Tailwind height steps)
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx();
          audioCtxRef.current = ctx;
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 64;
          source.connect(analyser);
          const data = new Uint8Array(analyser.frequencyBinCount);
          const tickLevels = () => {
            if (statusRef.current !== "recording") return;
            analyser.getByteFrequencyData(data);
            const buckets = [0, 0, 0, 0, 0];
            const step = Math.max(1, Math.floor(data.length / 5));
            for (let b = 0; b < 5; b++) {
              let sum = 0;
              for (let i = 0; i < step; i++) {
                sum += data[b * step + i] ?? 0;
              }
              const avg = sum / step;
              buckets[b] = Math.min(4, Math.floor((avg / 180) * 5));
            }
            setLevels(buckets);
            levelRafRef.current = window.requestAnimationFrame(tickLevels);
          };
          levelRafRef.current = window.requestAnimationFrame(tickLevels);
        }
      } catch {
        // Audio level visualizer is optional
      }

      recorder.start(1500);
      setStatusSync("recording");
      if (autoTranscribeRef.current) {
        prewarmVoiceTranscriptionTransport();
        startLiveRecognition();
      }

      // Smooth timer update
      timerIntervalRef.current = window.setInterval(() => {
        if (statusRef.current === "recording") {
          setElapsedMs(baseDurationMsRef.current + (Date.now() - segmentStartTsRef.current));
        }
      }, 200);

      // Periodic encrypted snapshot caching in IndexedDB so even unexpected closes preserve progress
      autosaveIntervalRef.current = window.setInterval(() => {
        if (statusRef.current !== "recording") return;
        const chunks = activeChunksRef.current;
        if (chunks.length === 0) return;
        const snapBlob = new Blob(chunks, { type: activeMimeRef.current });
        const segDur = Math.max(0, Date.now() - segmentStartTsRef.current);
        void persistSnapshotToIndexedDB(uId, scope, vKey, snapBlob, segDur);
      }, 3500);
    } catch (err) {
      cleanupHardware();
      const name = (err as { name?: string })?.name || "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        toast.error("Microphone permission denied");
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        toast.error("No microphone found");
      } else {
        toast.error("Could not start voice recording");
      }
      setStatusSync(segmentsRef.current.length > 0 ? "paused" : "idle");
    } finally {
      isStartingRef.current = false;
    }
  }, [
    enabled,
    stopPreviewAudio,
    cleanupHardware,
    persistSnapshotToIndexedDB,
    setStatusSync,
    startLiveRecognition,
  ]);

  const pause = useCallback(() => {
    if (statusRef.current !== "recording") return;
    void (async () => {
      await stopActiveSegment();
      setStatusSync(segmentsRef.current.length > 0 ? "paused" : "idle");
    })();
  }, [stopActiveSegment, setStatusSync]);

  const resume = useCallback(() => {
    if (statusRef.current === "recording" || statusRef.current === "saving") return;
    void startRecording();
  }, [startRecording]);

  const toggleMic = useCallback(() => {
    if (statusRef.current === "saving") return;
    if (statusRef.current === "recording") {
      pause();
    } else {
      void startRecording();
    }
  }, [pause, startRecording]);

  const togglePreview = useCallback(() => {
    if (statusRef.current !== "paused" || segmentsRef.current.length === 0) return;

    if (previewPlaying && previewAudioRef.current) {
      previewAudioRef.current.pause();
      setPreviewPlaying(false);
      return;
    }

    if (previewAudioRef.current) {
      previewAudioRef.current
        .play()
        .then(() => setPreviewPlaying(true))
        .catch(() => setPreviewPlaying(false));
      return;
    }

    void (async () => {
      setPreviewLoading(true);
      try {
        const combined = await combineVoiceSegments(segmentsRef.current);
        if (statusRef.current !== "paused") return;
        const url = URL.createObjectURL(combined.blob);
        previewUrlRef.current = url;
        const audio = new Audio(url);
        previewAudioRef.current = audio;
        audio.addEventListener("ended", () => setPreviewPlaying(false));
        audio.addEventListener("pause", () => setPreviewPlaying(false));
        audio.addEventListener("play", () => setPreviewPlaying(true));
        await audio.play();
      } catch {
        toast.error("Could not play voice preview");
        stopPreviewAudio();
      } finally {
        setPreviewLoading(false);
      }
    })();
  }, [previewPlaying, stopPreviewAudio]);

  const discard = useCallback(async () => {
    recordingRequestIdRef.current += 1;
    isStartingRef.current = false;
    stopPreviewAudio();
    stopLiveRecognition(false);
    clearLiveTranscript(true);
    setTranscribeProgress(null);
    const { userId: uId, draftScope: scope } = scopeRef.current;

    if (mediaRecorderRef.current) {
      const rec = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      try {
        if (rec.state !== "inactive") rec.stop();
      } catch {
        // ignore
      }
    }
    cleanupHardware();
    activeChunksRef.current = [];
    segmentsRef.current = [];
    baseDurationMsRef.current = 0;
    setElapsedMs(0);
    setStatusSync("idle");
    await deleteEncryptedVoiceDraft(uId, scope);
  }, [cleanupHardware, clearLiveTranscript, setStatusSync, stopLiveRecognition, stopPreviewAudio]);

  const finishAndSave = useCallback(async (): Promise<VoiceSaveResult | null> => {
    const { userId: uId, draftScope: scope, vaultKey: vKey } = scopeRef.current;
    if (!vKey) {
      toast.error("Unlock your vault to save voice notes");
      return null;
    }
    if (statusRef.current === "idle" && segmentsRef.current.length === 0) {
      return null;
    }
    if (statusRef.current === "saving") {
      return null;
    }

    stopPreviewAudio();
    const wasRecording = statusRef.current === "recording";
    stopLiveRecognition(true);
    const priorLiveTranscript = liveTranscriptRef.current;
    setStatusSync("saving");
    setTranscribeProgress(null);

    try {
      if (wasRecording) {
        await stopActiveSegment();
      }
      if (segmentsRef.current.length === 0) {
        setStatusSync("idle");
        setTranscribeProgress(null);
        await deleteEncryptedVoiceDraft(uId, scope);
        return null;
      }

      const combined = await combineVoiceSegments(segmentsRef.current);
      const shouldTranscribe = autoTranscribeRef.current;

      let attachment: VoiceNoteAttachment;
      let transcript = "";

      if (shouldTranscribe) {
        // Run encrypted storage upload and post-quantum encrypted chunked transcription simultaneously
        const [uploadRes, transcribeRes] = await Promise.allSettled([
          uploadEncryptedVoiceNote(uId, vKey, combined.blob, combined.durationMs),
          transcribeVoiceAudioBlob(combined.blob, {
            onProgress: (done, total) => {
              if (mountedRef.current) {
                setTranscribeProgress({ done, total });
              }
            },
          }),
        ]);
        if (uploadRes.status === "rejected") {
          throw uploadRes.reason;
        }
        attachment = uploadRes.value;
        if (transcribeRes.status === "fulfilled") {
          const whisperText = transcribeRes.value.trim();
          transcript = whisperText || priorLiveTranscript;
        } else {
          transcript = priorLiveTranscript;
          const reason =
            transcribeRes.reason instanceof Error
              ? transcribeRes.reason.message
              : "Voice note saved, but transcription failed";
          if (priorLiveTranscript) {
            toast.message("Saved with live transcript — click Transcribe on the clip to refine");
          } else {
            toast.error(`${reason} — you can retry from the voice clip`);
          }
        }
      } else {
        // Opted out: never send audio to any transcription API or AI — strictly client-side encrypted storage only
        attachment = await uploadEncryptedVoiceNote(uId, vKey, combined.blob, combined.durationMs);
      }

      // Auto-delete incomplete recording from browser cache immediately after saving
      await deleteEncryptedVoiceDraft(uId, scope);
      segmentsRef.current = [];
      baseDurationMsRef.current = 0;
      setElapsedMs(0);
      setTranscribeProgress(null);
      clearLiveTranscript(false);
      setStatusSync("idle");

      onUploadedRef.current?.(attachment, transcript, priorLiveTranscript);
      return { attachment, transcript, replacedLiveTranscript: priorLiveTranscript };
    } catch (err) {
      setTranscribeProgress(null);
      toast.error(err instanceof Error ? err.message : "Failed to save voice note");
      setStatusSync(segmentsRef.current.length > 0 ? "paused" : "idle");
      return null;
    }
  }, [
    clearLiveTranscript,
    setStatusSync,
    stopActiveSegment,
    stopLiveRecognition,
    stopPreviewAudio,
  ]);

  return {
    status,
    elapsedMs,
    levels,
    previewPlaying,
    previewLoading,
    hasDraft: status === "recording" || status === "paused" || status === "saving",
    autoTranscribe,
    liveTranscript,
    transcribeProgress,
    setAutoTranscribe,
    toggleAutoTranscribe,
    toggleMic,
    pause,
    resume,
    togglePreview,
    finishAndSave,
    discard,
  };
}

export function VoiceMicButton({
  recorder,
  disabled = false,
}: {
  recorder: VoiceRecorderController;
  disabled?: boolean;
}) {
  const isRecording = recorder.status === "recording";
  const isPaused = recorder.status === "paused";
  const isSaving = recorder.status === "saving";

  return (
    <button
      type="button"
      disabled={disabled || isSaving}
      onClick={recorder.toggleMic}
      aria-label={
        isRecording
          ? "Pause voice recording"
          : isPaused
            ? "Resume voice recording"
            : "Record voice note"
      }
      title={isRecording ? "Pause" : isPaused ? "Resume" : "Voice note"}
      className={`relative inline-flex items-center justify-center gap-1.5 rounded-md p-1.5 text-sm transition disabled:opacity-50 lg:px-2 lg:py-1 ${
        isRecording
          ? "bg-destructive/12 text-destructive hover:bg-destructive/20"
          : isPaused
            ? "bg-secondary text-primary hover:bg-secondary/80"
            : "text-foreground/80 hover:bg-secondary hover:text-primary"
      }`}
    >
      {isSaving ? (
        <Loader2 className="size-4 animate-spin text-sepia" />
      ) : (
        <Mic className={`size-4 ${isRecording ? "animate-pulse" : "text-sepia"}`} />
      )}
      <span className="hidden lg:inline">Voice</span>
      {isPaused && (
        <span
          aria-hidden="true"
          className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-accent"
        />
      )}
    </button>
  );
}

export function VoiceRecorderBar({ recorder }: { recorder: VoiceRecorderController }) {
  if (recorder.status === "idle") return null;

  const isRecording = recorder.status === "recording";
  const isPaused = recorder.status === "paused";
  const isSaving = recorder.status === "saving";
  const progress = recorder.transcribeProgress;

  return (
    <div className="border-b border-border/70 bg-secondary/25 px-4 py-2 sm:px-6">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-5 shrink-0 items-center gap-0.5" aria-hidden="true">
            {recorder.levels.map((lvl, idx) => (
              <span
                key={idx}
                className={`w-0.5 rounded-full transition-all duration-100 ${
                  isRecording ? "bg-destructive/85" : "bg-sepia/50"
                } ${BAR_HEIGHT_CLASSES[isRecording ? lvl : 0]}`}
              />
            ))}
          </div>

          <span className="shrink-0 text-xs font-medium tabular-nums text-foreground/85">
            {formatVoiceDuration(recorder.elapsedMs)}
          </span>

          {isSaving && recorder.autoTranscribe && (
            <span className="truncate text-xs tabular-nums text-muted-foreground">
              {progress && progress.total > 1
                ? `Transcribing ${progress.done}/${progress.total}...`
                : "Transcribing..."}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={isSaving}
            aria-pressed={recorder.autoTranscribe}
            onClick={recorder.toggleAutoTranscribe}
            aria-label={
              recorder.autoTranscribe
                ? "Auto-transcribe on (click to disable)"
                : "Auto-transcribe off — audio only (click to enable)"
            }
            title={
              recorder.autoTranscribe
                ? "Auto-transcribe: On (live words + full transcript on save)"
                : "Auto-transcribe: Off — audio is never sent to any AI or API"
            }
            className={`flex h-7 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full border px-2 text-xs font-medium transition disabled:opacity-50 ${
              recorder.autoTranscribe
                ? "border-primary/35 bg-secondary text-primary hover:bg-secondary/80"
                : "border-border bg-card text-muted-foreground hover:bg-secondary hover:text-foreground"
            }`}
          >
            {recorder.autoTranscribe ? (
              <Captions className="size-3.5 shrink-0" />
            ) : (
              <CaptionsOff className="size-3.5 shrink-0" />
            )}
            <span className="hidden lg:inline">
              {recorder.autoTranscribe ? "Transcribe: On" : "Transcribe: Off"}
            </span>
          </button>

          {isRecording && (
            <button
              type="button"
              onClick={recorder.pause}
              aria-label="Pause recording"
              title="Pause"
              className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-card text-foreground/85 transition hover:bg-secondary hover:text-primary"
            >
              <Pause className="size-3.5" />
            </button>
          )}

          {isPaused && (
            <>
              <button
                type="button"
                onClick={recorder.resume}
                aria-label="Resume recording"
                title="Resume"
                className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-card text-sepia transition hover:bg-secondary hover:text-primary"
              >
                <Mic className="size-3.5" />
              </button>
              <button
                type="button"
                disabled={recorder.previewLoading}
                onClick={recorder.togglePreview}
                aria-label={recorder.previewPlaying ? "Pause preview" : "Play preview"}
                title={recorder.previewPlaying ? "Pause" : "Play"}
                className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-card text-foreground/85 transition hover:bg-secondary hover:text-primary disabled:opacity-50"
              >
                {recorder.previewLoading ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : recorder.previewPlaying ? (
                  <Pause className="size-3.5" />
                ) : (
                  <Play className="size-3.5 translate-x-0.5" />
                )}
              </button>
            </>
          )}

          <button
            type="button"
            disabled={isSaving}
            onClick={() => void recorder.finishAndSave()}
            aria-label="Save voice note"
            title="Save"
            className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-2xs transition hover:opacity-95 active:scale-95 disabled:opacity-50"
          >
            {isSaving ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Check className="size-3.5" />
            )}
          </button>

          <button
            type="button"
            disabled={isSaving}
            onClick={() => void recorder.discard()}
            aria-label="Discard recording"
            title="Discard"
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition hover:bg-secondary hover:text-destructive disabled:opacity-50"
          >
            <Trash2 className="size-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

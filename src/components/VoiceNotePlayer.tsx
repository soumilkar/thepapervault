import { memo, useEffect, useRef, useState } from "react";
import { Captions, Loader2, Mic, Pause, Play, X } from "lucide-react";
import { toast } from "sonner";
import {
  formatVoiceDuration,
  loadDecryptedVoiceNoteUrl,
  VOICE_MEDIA_BUCKET,
  type VoiceNoteAttachment,
} from "@/lib/voice-notes";
import { peekDecryptedMediaUrl } from "@/lib/offline-supabase";
import { VAULT_LOCKED_EVENT } from "@/lib/vault";

export type VoiceTranscribeHandler = (
  voiceNote: VoiceNoteAttachment,
  onProgress: (done: number, total: number) => void,
) => Promise<void>;

export const VoiceNotePlayer = memo(function VoiceNotePlayer({
  voiceNote,
  cryptoKey,
  onRemove,
  onTranscribe,
}: {
  voiceNote: VoiceNoteAttachment;
  cryptoKey: CryptoKey | null;
  onRemove?: () => void;
  onTranscribe?: VoiceTranscribeHandler;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [src, setSrc] = useState<string | null>(() =>
    peekDecryptedMediaUrl(VOICE_MEDIA_BUCKET, voiceNote.path, voiceNote.iv),
  );
  const [loading, setLoading] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [transcribeProgress, setTranscribeProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [durationSec, setDurationSec] = useState(() =>
    voiceNote.durationMs > 0 ? voiceNote.durationMs / 1000 : 0,
  );

  useEffect(() => {
    const cached = peekDecryptedMediaUrl(VOICE_MEDIA_BUCKET, voiceNote.path, voiceNote.iv);
    setSrc(cached);
    setPlaying(false);
    setCurrentTime(0);
    setTranscribing(false);
    setTranscribeProgress(null);
    setDurationSec(voiceNote.durationMs > 0 ? voiceNote.durationMs / 1000 : 0);
  }, [voiceNote.id, voiceNote.path, voiceNote.iv, voiceNote.durationMs]);

  useEffect(() => {
    const onLock = () => {
      if (audioRef.current) {
        audioRef.current.pause();
      }
      setSrc(null);
      setPlaying(false);
      setCurrentTime(0);
      setTranscribing(false);
      setTranscribeProgress(null);
    };
    if (!cryptoKey) {
      onLock();
    }
    if (typeof window === "undefined") return;
    window.addEventListener(VAULT_LOCKED_EVENT, onLock);
    return () => window.removeEventListener(VAULT_LOCKED_EVENT, onLock);
  }, [cryptoKey]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;

    const handleTimeUpdate = () => setCurrentTime(el.currentTime || 0);
    const handleLoadedMetadata = () => {
      if (Number.isFinite(el.duration) && el.duration > 0) {
        setDurationSec(el.duration);
      }
    };
    const handleEnded = () => {
      setPlaying(false);
      setCurrentTime(0);
    };
    const handlePause = () => setPlaying(false);
    const handlePlay = () => setPlaying(true);

    el.addEventListener("timeupdate", handleTimeUpdate);
    el.addEventListener("loadedmetadata", handleLoadedMetadata);
    el.addEventListener("durationchange", handleLoadedMetadata);
    el.addEventListener("ended", handleEnded);
    el.addEventListener("pause", handlePause);
    el.addEventListener("play", handlePlay);

    return () => {
      el.removeEventListener("timeupdate", handleTimeUpdate);
      el.removeEventListener("loadedmetadata", handleLoadedMetadata);
      el.removeEventListener("durationchange", handleLoadedMetadata);
      el.removeEventListener("ended", handleEnded);
      el.removeEventListener("pause", handlePause);
      el.removeEventListener("play", handlePlay);
    };
  }, [src]);

  const togglePlay = async () => {
    if (loading) return;

    if (!src) {
      if (!cryptoKey) {
        toast.error("Unlock your vault to play this voice note");
        return;
      }
      setLoading(true);
      try {
        const url = await loadDecryptedVoiceNoteUrl(voiceNote, cryptoKey);
        if (!url) {
          toast.error("Could not load voice note");
          return;
        }
        setSrc(url);
        window.setTimeout(() => {
          const el = audioRef.current;
          if (!el) return;
          el.play().catch(() => setPlaying(false));
        }, 30);
      } catch {
        toast.error("Could not decrypt voice note");
      } finally {
        setLoading(false);
      }
      return;
    }

    const el = audioRef.current;
    if (!el) return;
    if (playing) {
      el.pause();
    } else {
      el.play().catch(() => setPlaying(false));
    }
  };

  const handleSeek = (nextSec: number) => {
    setCurrentTime(nextSec);
    if (audioRef.current && Number.isFinite(nextSec)) {
      audioRef.current.currentTime = nextSec;
    }
  };

  const handleTranscribeClick = async () => {
    if (!onTranscribe || transcribing) return;
    if (!cryptoKey) {
      toast.error("Unlock your vault to transcribe this voice note");
      return;
    }
    setTranscribing(true);
    setTranscribeProgress(null);
    try {
      await onTranscribe(voiceNote, (done, total) => {
        setTranscribeProgress({ done, total });
      });
    } finally {
      setTranscribing(false);
      setTranscribeProgress(null);
    }
  };

  const effectiveMax = durationSec > 0 ? durationSec : 1;

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="flex items-center gap-2.5 rounded-xl border border-border/80 bg-secondary/35 px-3 py-2 shadow-2xs"
    >
      <button
        type="button"
        onClick={() => void togglePlay()}
        disabled={loading}
        aria-label={playing ? "Pause voice note" : "Play voice note"}
        className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-2xs transition hover:opacity-95 active:scale-95 disabled:opacity-60"
      >
        {loading ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : playing ? (
          <Pause className="size-3.5" />
        ) : (
          <Play className="size-3.5 translate-x-0.5" />
        )}
      </button>

      <Mic className="size-3.5 shrink-0 text-sepia/80" aria-hidden="true" />

      <input
        type="range"
        min={0}
        max={effectiveMax}
        step={0.1}
        value={Math.min(currentTime, effectiveMax)}
        onChange={(e) => handleSeek(Number(e.target.value))}
        disabled={!src}
        aria-label="Seek voice note"
        className="h-1.5 min-w-0 flex-1 cursor-pointer accent-primary disabled:cursor-default disabled:opacity-60"
      />

      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
        {playing || currentTime > 0
          ? `${formatVoiceDuration(currentTime * 1000)} / ${formatVoiceDuration(durationSec * 1000)}`
          : formatVoiceDuration(durationSec * 1000)}
      </span>

      {onTranscribe && cryptoKey && (
        <button
          type="button"
          disabled={transcribing}
          onClick={() => void handleTranscribeClick()}
          aria-label="Transcribe voice note"
          title="Transcribe or re-transcribe this voice recording"
          className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-border/80 bg-card/85 px-2 text-xs font-medium text-foreground/80 transition hover:bg-secondary hover:text-primary disabled:opacity-60"
        >
          {transcribing ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
          ) : (
            <Captions className="size-3.5 shrink-0 text-sepia" />
          )}
          <span className="hidden tabular-nums sm:inline">
            {transcribing
              ? transcribeProgress && transcribeProgress.total > 1
                ? `${transcribeProgress.done}/${transcribeProgress.total}`
                : "Transcribing..."
              : "Transcribe"}
          </span>
        </button>
      )}

      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label="Remove voice note"
          className="shrink-0 rounded-md p-1 text-muted-foreground transition hover:bg-secondary hover:text-destructive"
        >
          <X className="size-3.5" />
        </button>
      )}

      {src && <audio ref={audioRef} src={src} preload="metadata" />}
    </div>
  );
});

export function VoiceNoteList({
  voiceNotes,
  cryptoKey,
  onRemove,
  onTranscribe,
  className = "space-y-2",
}: {
  voiceNotes: VoiceNoteAttachment[];
  cryptoKey: CryptoKey | null;
  onRemove?: (id: string) => void;
  onTranscribe?: VoiceTranscribeHandler;
  className?: string;
}) {
  if (!voiceNotes || voiceNotes.length === 0) return null;
  return (
    <div className={className}>
      {voiceNotes.map((vn) => (
        <VoiceNotePlayer
          key={vn.id}
          voiceNote={vn}
          cryptoKey={cryptoKey}
          onRemove={onRemove ? () => onRemove(vn.id) : undefined}
          onTranscribe={onTranscribe}
        />
      ))}
    </div>
  );
}

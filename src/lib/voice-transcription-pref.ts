import { useCallback, useEffect, useState } from "react";

export const VOICE_AUTO_TRANSCRIBE_STORAGE_KEY = "papervault:voice_auto_transcribe:v1";
const VOICE_AUTO_TRANSCRIBE_EVENT = "papervault:voice-auto-transcribe-changed";

export function parseVoiceAutoTranscribeValue(raw: string | null | undefined): boolean {
  if (raw === "0" || raw === "false") return false;
  if (raw === "1" || raw === "true") return true;
  return true;
}

export function readVoiceAutoTranscribePref(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return parseVoiceAutoTranscribeValue(
      window.localStorage.getItem(VOICE_AUTO_TRANSCRIBE_STORAGE_KEY),
    );
  } catch {
    return true;
  }
}

export function writeVoiceAutoTranscribePref(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(VOICE_AUTO_TRANSCRIBE_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // ignore storage quota/privacy restrictions
  }
  window.dispatchEvent(new CustomEvent<boolean>(VOICE_AUTO_TRANSCRIBE_EVENT, { detail: enabled }));
}

export function useVoiceAutoTranscribePref(): [boolean, (next: boolean) => void] {
  const [enabled, setEnabledState] = useState<boolean>(() => readVoiceAutoTranscribePref());

  useEffect(() => {
    const onCustom = (ev: Event) => {
      const detail = (ev as CustomEvent<boolean>).detail;
      if (typeof detail === "boolean") {
        setEnabledState(detail);
      } else {
        setEnabledState(readVoiceAutoTranscribePref());
      }
    };
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === VOICE_AUTO_TRANSCRIBE_STORAGE_KEY) {
        setEnabledState(parseVoiceAutoTranscribeValue(ev.newValue));
      }
    };
    window.addEventListener(VOICE_AUTO_TRANSCRIBE_EVENT, onCustom);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(VOICE_AUTO_TRANSCRIBE_EVENT, onCustom);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const setEnabled = useCallback((next: boolean) => {
    setEnabledState(next);
    writeVoiceAutoTranscribePref(next);
  }, []);

  return [enabled, setEnabled];
}

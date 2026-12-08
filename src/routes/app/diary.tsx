import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import {
  Trash2,
  X,
  Download,
  Pencil,
  Check,
  Globe,
  Lock,
  FolderPlus,
  Folder,
  Search,
  ScanText,
  Loader2,
} from "lucide-react";
import { RichText } from "@/components/RichText";
import { RichEditor } from "@/components/RichEditor";
import { folderOptions, folderWithDescendants, type FolderRow } from "@/lib/folders";
import { previewText } from "@/lib/rich-text";
import { downloadTextFile } from "@/lib/download";
import { useVault } from "@/lib/vault";
import { getBrowserNow } from "@/lib/browser-time";
import {
  fetchStorageBytesWithOfflineCache,
  fetchStorageUrlWithOfflineCache,
  peekDecryptedMediaUrl,
  setDecryptedMediaUrl,
} from "@/lib/offline-supabase";
import {
  decryptBytes,
  decryptField,
  decryptText,
  encryptBlob,
  encryptField,
  encryptText,
  peekCachedDecryptedText,
} from "@/lib/crypto";
import {
  mergeProgressiveBatch,
  prioritizeProgressiveItem,
  runScopedSerialDecryption,
  sortMostRecentFirst,
} from "@/lib/progressive-decrypt";
import { MusicSearch, MusicPlayer, type SelectedTrack } from "@/components/MusicSearch";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { AppSelect } from "@/components/AppSelect";
import { useBrowserDraft } from "@/lib/browser-drafts";
import { type DiaryMetricRow } from "@/lib/diary-metrics";
import { transcribeHandwritingFile } from "@/lib/handwriting-ocr";
import { transcribeVoiceAudioBlob } from "@/lib/voice-transcription";
import {
  mergeTranscribedText,
  replaceLiveTranscriptSegment,
} from "@/lib/voice-transcription-utils";
import { VoiceNoteList } from "@/components/VoiceNotePlayer";
import {
  useVoiceNoteRecorder,
  VoiceMicButton,
  VoiceRecorderBar,
} from "@/components/VoiceNoteRecorder";
import {
  deleteUploadedVoiceNotes,
  loadDecryptedVoiceNoteBlob,
  normalizeVoiceNotes,
  type VoiceNoteAttachment,
} from "@/lib/voice-notes";

const NONE = "__none__";

function countWords(s: string) {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

function formatSavedDayAndTime(isoOrDate?: string | null): { day: string; time: string } {
  if (!isoOrDate) return { day: "", time: "" };
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return { day: "", time: "" };
  return {
    day: d.toLocaleDateString(undefined, { weekday: "long" }),
    time: d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
  };
}

export const Route = createFileRoute("/app/diary")({
  component: DiaryPage,
});

type DiaryEncryptedPayload = {
  t?: string;
  c?: string;
  m?: string;
  wc?: number;
  day?: string;
  tm?: string;
  mu?: SelectedTrack | null;
  vn?: VoiceNoteAttachment[];
};

type DiaryRowRaw = {
  id: string;
  title: string | null;
  content: string;
  mood: string | null;
  entry_date: string;
  image_path: string | null;
  iv: string | null;
  is_public: boolean;
  folder_id: string | null;
  music_track_id: string | null;
  music_track_name: string | null;
  music_artist: string | null;
  music_preview_url: string | null;
  music_artwork_url: string | null;
  word_count: number | null;
  created_at: string;
};

type Entry = {
  id: string;
  title: string;
  content: string;
  mood: string;
  entry_date: string;
  image_path: string | null;
  is_public: boolean;
  folder_id: string | null;
  music: SelectedTrack | null;
  voice_notes: VoiceNoteAttachment[];
  word_count: number;
  saved_day: string;
  saved_time: string;
  created_at: string;
  decrypting?: boolean;
};

type Sort = "newest" | "oldest" | "title";

const NULL_MUSIC_COLUMNS = {
  music_track_id: null,
  music_track_name: null,
  music_artist: null,
  music_preview_url: null,
  music_artwork_url: null,
};

function DiaryPage() {
  const { user } = Route.useRouteContext();
  const { key } = useVault();
  const qc = useQueryClient();
  type DiaryDraft = {
    title: string;
    content: string;
    mood: string;
    isPublic: boolean;
    folderId: string | null;
    music: SelectedTrack | null;
    voiceNotes?: VoiceNoteAttachment[];
  };
  const [draft, setDraft, clearDraft] = useBrowserDraft<DiaryDraft>(
    `papervault:diary-draft:${user.id}`,
    {
      title: "",
      content: "",
      mood: "",
      isPublic: false,
      folderId: null,
      music: null,
      voiceNotes: [],
    },
  );
  const { title, content, mood, isPublic, folderId, music } = draft;
  const draftVoiceNotes = useMemo(() => normalizeVoiceNotes(draft.voiceNotes), [draft.voiceNotes]);
  const setTitle = (value: string) => setDraft((current) => ({ ...current, title: value }));
  const setContent = (value: string) => setDraft((current) => ({ ...current, content: value }));
  const setMood = (value: string) => setDraft((current) => ({ ...current, mood: value }));
  const setIsPublic = (value: boolean) => setDraft((current) => ({ ...current, isPublic: value }));
  const setFolderId = (value: string | null) =>
    setDraft((current) => ({ ...current, folderId: value }));
  const setMusic = (value: SelectedTrack | null) =>
    setDraft((current) => ({ ...current, music: value }));
  const setDraftVoiceNotes = useCallback(
    (updater: (prev: VoiceNoteAttachment[]) => VoiceNoteAttachment[]) => {
      setDraft((current) => ({
        ...current,
        voiceNotes: updater(normalizeVoiceNotes(current.voiceNotes)),
      }));
    },
    [setDraft],
  );
  const [photo, setPhoto] = useState<File | null>(null);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const [filterFolder, setFilterFolder] = useState<string | "all">("all");
  const [sort, setSort] = useState<Sort>("newest");
  const [newFolder, setNewFolder] = useState("");
  const [newFolderParent, setNewFolderParent] = useState<string>(NONE);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!photo) {
      setPhotoPreview(null);
      return;
    }
    const url = URL.createObjectURL(photo);
    setPhotoPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [photo]);

  const folders = useQuery({
    enabled: !!key,
    queryKey: ["diary-folders", user.id],
    queryFn: async (): Promise<FolderRow[]> => {
      const { data, error } = await supabase
        .from("diary_folders")
        .select("id,name,parent_id")
        .eq("user_id", user.id);
      if (error) throw error;
      const raw = data ?? [];
      if (!key) return [];
      const decoded = await Promise.all(
        raw.map(async (f) => {
          try {
            const { plaintext, wasEncrypted } = await decryptField(key, f.name);
            if (!wasEncrypted && f.name) {
              const encName = await encryptField(key, f.name);
              void supabase
                .from("diary_folders")
                .update({ name: encName })
                .eq("id", f.id)
                .eq("user_id", user.id);
            }
            return { id: f.id, name: plaintext, parent_id: f.parent_id };
          } catch {
            return { id: f.id, name: "[Locked folder]", parent_id: f.parent_id };
          }
        }),
      );
      return decoded.sort((a, b) => a.name.localeCompare(b.name));
    },
  });
  const fOpts = useMemo(() => folderOptions(folders.data ?? []), [folders.data]);

  const entries = useQuery({
    enabled: !!key,
    queryKey: ["diary", user.id],
    queryFn: async (): Promise<Entry[]> => {
      const { data, error } = await supabase
        .from("diary_entries")
        .select("*")
        .eq("user_id", user.id)
        .order("entry_date", { ascending: false })
        .order("created_at", { ascending: false });
      if (error) throw error;
      const rows = sortMostRecentFirst(
        (data ?? []) as unknown as DiaryRowRaw[],
        (r) => r.created_at || r.entry_date,
      );

      const decryptDiaryRow = async (row: DiaryRowRaw): Promise<Entry> => {
        let t = row.title ?? "";
        let c = row.content;
        let m = row.mood ?? "";
        let mu: SelectedTrack | null = row.music_preview_url
          ? {
              music_track_id: row.music_track_id ?? "",
              music_track_name: row.music_track_name ?? "",
              music_artist: row.music_artist ?? "",
              music_preview_url: row.music_preview_url,
              music_artwork_url: row.music_artwork_url ?? "",
            }
          : null;

        let vn: VoiceNoteAttachment[] = [];
        const fallbackSaved = formatSavedDayAndTime(row.created_at || row.entry_date);
        let savedDay = fallbackSaved.day;
        let savedTime = fallbackSaved.time;
        let wc = row.word_count ?? 0;

        if (row.iv && key) {
          try {
            const plain = await decryptText(key, row.content, row.iv);
            const obj = JSON.parse(plain) as DiaryEncryptedPayload;
            t = obj.t ?? "";
            c = obj.c ?? "";
            m = obj.m ?? "";
            wc = typeof obj.wc === "number" ? obj.wc : countWords(c);
            if (obj.day) savedDay = obj.day;
            if (obj.tm) savedTime = obj.tm;
            if (obj.mu) mu = obj.mu;
            vn = normalizeVoiceNotes(obj.vn);

            // If any legacy plaintext metadata columns remain on a private entry, scrub them into the ciphertext
            const hasLeakedMeta =
              !row.is_public &&
              (row.title !== null ||
                row.mood !== null ||
                (row.word_count !== null && row.word_count !== 0) ||
                row.music_preview_url !== null ||
                obj.wc === undefined);
            if (hasLeakedMeta) {
              const upgradedPayload: DiaryEncryptedPayload = {
                t,
                c,
                m,
                wc,
                day: savedDay,
                tm: savedTime,
                mu,
                ...(vn.length > 0 ? { vn } : {}),
              };
              const reEnc = await encryptText(key, JSON.stringify(upgradedPayload));
              void supabase
                .from("diary_entries")
                .update({
                  title: null,
                  mood: null,
                  content: reEnc.ct,
                  iv: reEnc.iv,
                  word_count: 0,
                  ...NULL_MUSIC_COLUMNS,
                } as never)
                .eq("id", row.id)
                .eq("user_id", user.id);
            }
          } catch {
            c = "[Could not decrypt this entry]";
          }
        } else if (!row.is_public && !row.iv && key) {
          wc = countWords(c);
          // Legacy unencrypted private entry: immediately encrypt all fields and scrub plaintext columns
          const upgradedPayload: DiaryEncryptedPayload = {
            t,
            c,
            m,
            wc,
            day: savedDay,
            tm: savedTime,
            mu,
          };
          const enc = await encryptText(key, JSON.stringify(upgradedPayload));
          void supabase
            .from("diary_entries")
            .update({
              title: null,
              mood: null,
              content: enc.ct,
              iv: enc.iv,
              word_count: 0,
              ...NULL_MUSIC_COLUMNS,
            } as never)
            .eq("id", row.id)
            .eq("user_id", user.id);
        } else {
          wc = row.word_count || countWords(c);
        }

        return {
          id: row.id,
          title: t,
          content: c,
          mood: m,
          entry_date: row.entry_date,
          image_path: row.image_path,
          is_public: row.is_public,
          folder_id: row.folder_id,
          music: mu,
          voice_notes: vn,
          word_count: wc,
          saved_day: savedDay,
          saved_time: savedTime,
          created_at: row.created_at,
          decrypting: false,
        };
      };

      const handle = await runScopedSerialDecryption<DiaryRowRaw, Entry>(`diary:${user.id}`, {
        items: rows,
        getId: (r) => r.id,
        initialCount: 4,
        initialBudgetMs: 24,
        flushEvery: 2,
        flushIntervalMs: 55,
        isInstant: (r) =>
          !r.iv || !key || peekCachedDecryptedText(key, r.content, r.iv) !== undefined,
        makePlaceholder: (r) => {
          const fallbackSaved = formatSavedDayAndTime(r.created_at || r.entry_date);
          return {
            id: r.id,
            title: "",
            content: "",
            mood: "",
            entry_date: r.entry_date,
            image_path: r.image_path,
            is_public: r.is_public,
            folder_id: r.folder_id,
            music: null,
            voice_notes: [],
            word_count: r.word_count ?? 0,
            saved_day: fallbackSaved.day,
            saved_time: fallbackSaved.time,
            created_at: r.created_at,
            decrypting: Boolean(r.iv && key),
          };
        },
        decryptItem: decryptDiaryRow,
        onBatch: (batch) => {
          qc.setQueryData<Entry[]>(["diary", user.id], (prev) =>
            mergeProgressiveBatch(prev, batch, (item) => Boolean(item.decrypting)),
          );
        },
      });

      return handle.initialItems;
    },
  });

  const filteredSorted = useMemo(() => {
    let rows = entries.data ?? [];
    if (filterFolder === "none") rows = rows.filter((e) => !e.folder_id);
    else if (filterFolder !== "all") {
      const ids = folderWithDescendants(folders.data ?? [], filterFolder);
      rows = rows.filter((e) => e.folder_id && ids.has(e.folder_id));
    }
    const q = query.trim().toLowerCase();
    if (q)
      rows = rows.filter((e) =>
        `${e.title}\n${e.content}\n${e.mood}\n${e.entry_date}`.toLowerCase().includes(q),
      );
    rows = [...rows].sort((a, b) => {
      if (sort === "title") return (a.title || "").localeCompare(b.title || "");
      const cmp = new Date(a.entry_date).getTime() - new Date(b.entry_date).getTime();
      if (cmp !== 0) return sort === "newest" ? -cmp : cmp;
      const cTime = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
      return sort === "newest" ? -cTime : cTime;
    });
    return rows;
  }, [entries.data, folders.data, filterFolder, sort, query]);

  const invalidateDiaryQueries = useCallback(() => {
    qc.invalidateQueries({ queryKey: ["diary"] });
    qc.invalidateQueries({ queryKey: ["diary-metrics"] });
    qc.invalidateQueries({ queryKey: ["public-diary-feed"] });
    qc.invalidateQueries({ queryKey: ["dashboard-counts"] });
    qc.invalidateQueries({ queryKey: ["gallery"] });
  }, [qc]);

  const create = useMutation({
    mutationFn: async (vars: {
      id: string;
      entryDate: string;
      createdAt: string;
      title: string;
      content: string;
      mood: string;
      isPublic: boolean;
      folderId: string | null;
      music: SelectedTrack | null;
      voiceNotes: VoiceNoteAttachment[];
      photo: File | null;
      optimisticImagePath: string | null;
    }): Promise<Entry> => {
      const musicPatch = {
        music_track_id: vars.music?.music_track_id ?? null,
        music_track_name: vars.music?.music_track_name ?? null,
        music_artist: vars.music?.music_artist ?? null,
        music_preview_url: vars.music?.music_preview_url ?? null,
        music_artwork_url: vars.music?.music_artwork_url ?? null,
      };
      const wordCount = countWords(vars.content);
      const { day: savedDay, time: savedTime } = formatSavedDayAndTime(vars.createdAt);

      if (vars.isPublic) {
        const { error } = await supabase.from("diary_entries").insert({
          id: vars.id,
          user_id: user.id,
          title: vars.title || null,
          content: vars.content,
          mood: vars.mood || null,
          is_public: true,
          folder_id: vars.folderId,
          visibility: "public_anon",
          word_count: wordCount,
          entry_date: vars.entryDate,
          created_at: vars.createdAt,
          ...musicPatch,
        } as never);
        if (error) throw error;
        return {
          id: vars.id,
          title: vars.title || "",
          content: vars.content,
          mood: vars.mood || "",
          entry_date: vars.entryDate,
          image_path: null,
          is_public: true,
          folder_id: vars.folderId,
          music: vars.music,
          voice_notes: [],
          word_count: wordCount,
          saved_day: savedDay,
          saved_time: savedTime,
          created_at: vars.createdAt,
        };
      }
      if (!key) throw new Error("Vault is locked");
      let imagePath: string | null = null;
      if (vars.photo) {
        const ALLOWED: Record<string, string> = {
          "image/jpeg": "jpg",
          "image/png": "png",
          "image/webp": "webp",
          "image/gif": "gif",
        };
        if (!ALLOWED[vars.photo.type])
          throw new Error("Only JPEG, PNG, WebP, or GIF images are allowed");
        if (vars.photo.size > 15 * 1024 * 1024) throw new Error("Photo must be smaller than 15 MB");
        imagePath = vars.optimisticImagePath || `${user.id}/${crypto.randomUUID()}.bin`;
        const { blob, iv: imgIv, mime: optimizedMime } = await encryptBlob(key, vars.photo);
        const { error: upErr } = await supabase.storage
          .from("gallery")
          .upload(imagePath, blob, { contentType: "application/octet-stream" });
        if (upErr) throw upErr;
        const captionPlain = vars.title || vars.content.slice(0, 60) || "from my diary";
        const { ct: capCt, iv: capIv } = await encryptText(key, captionPlain);
        await supabase.from("gallery_images").insert({
          user_id: user.id,
          storage_path: imagePath,
          caption: capCt,
          iv: imgIv,
          caption_iv: capIv,
          mime: optimizedMime || vars.photo.type,
          created_at: vars.createdAt,
        });
      }
      const payload: DiaryEncryptedPayload = {
        t: vars.title,
        c: vars.content,
        m: vars.mood,
        wc: wordCount,
        day: savedDay,
        tm: savedTime,
        mu: vars.music,
        ...(vars.voiceNotes.length > 0 ? { vn: vars.voiceNotes } : {}),
      };
      const { ct, iv } = await encryptText(key, JSON.stringify(payload));
      const { error } = await supabase.from("diary_entries").insert({
        id: vars.id,
        user_id: user.id,
        title: null,
        content: ct,
        mood: null,
        image_path: imagePath,
        visibility: "private",
        is_public: false,
        folder_id: vars.folderId,
        iv,
        word_count: 0,
        entry_date: vars.entryDate,
        created_at: vars.createdAt,
        ...NULL_MUSIC_COLUMNS,
      } as never);
      if (error) throw error;
      return {
        id: vars.id,
        title: vars.title || "",
        content: vars.content,
        mood: vars.mood || "",
        entry_date: vars.entryDate,
        image_path: imagePath,
        is_public: false,
        folder_id: vars.folderId,
        music: vars.music,
        voice_notes: vars.voiceNotes,
        word_count: wordCount,
        saved_day: savedDay,
        saved_time: savedTime,
        created_at: vars.createdAt,
      };
    },
    onMutate: async (vars) => {
      await Promise.all([
        qc.cancelQueries({ queryKey: ["diary", user.id] }),
        qc.cancelQueries({ queryKey: ["diary-metrics", user.id] }),
      ]);
      const prevEntries = qc.getQueryData<Entry[]>(["diary", user.id]);
      const prevMetrics = qc.getQueryData<DiaryMetricRow[]>(["diary-metrics", user.id]);
      const prevDraft = draft;
      const prevPhoto = vars.photo;

      if (vars.photo && vars.optimisticImagePath) {
        setDecryptedMediaUrl(
          "gallery",
          vars.optimisticImagePath,
          null,
          URL.createObjectURL(vars.photo),
        );
      }

      const wordCount = countWords(vars.content);
      const { day: savedDay, time: savedTime } = formatSavedDayAndTime(vars.createdAt);

      const optimisticEntry: Entry = {
        id: vars.id,
        title: vars.title || "",
        content: vars.content,
        mood: vars.mood || "",
        entry_date: vars.entryDate,
        image_path: vars.isPublic ? null : vars.optimisticImagePath,
        is_public: vars.isPublic,
        folder_id: vars.folderId,
        music: vars.music,
        voice_notes: vars.isPublic ? [] : vars.voiceNotes,
        word_count: wordCount,
        saved_day: savedDay,
        saved_time: savedTime,
        created_at: vars.createdAt,
      };

      qc.setQueryData<Entry[]>(["diary", user.id], (old) => [
        optimisticEntry,
        ...(old ?? []).filter((e) => e.id !== optimisticEntry.id),
      ]);
      qc.setQueryData<DiaryMetricRow[]>(["diary-metrics", user.id], (old) => [
        {
          id: optimisticEntry.id,
          entry_date: optimisticEntry.entry_date,
          word_count: wordCount,
        },
        ...(old ?? []).filter((m) => m.id !== optimisticEntry.id),
      ]);

      clearDraft();
      setPhoto(null);
      toast.success("Entry saved");

      return { prevEntries, prevMetrics, prevDraft, prevPhoto };
    },
    onError: (e: Error, _vars, context) => {
      if (context?.prevEntries !== undefined) {
        qc.setQueryData(["diary", user.id], context.prevEntries);
      }
      if (context?.prevMetrics !== undefined) {
        qc.setQueryData(["diary-metrics", user.id], context.prevMetrics);
      }
      if (context?.prevDraft) {
        setDraft(context.prevDraft);
      }
      if (context?.prevPhoto) {
        setPhoto(context.prevPhoto);
      }
      toast.error(e.message);
    },
    onSettled: () => {
      invalidateDiaryQueries();
      qc.invalidateQueries({ queryKey: ["gallery"] });
    },
  });

  const update = useMutation({
    mutationFn: async (vars: {
      id: string;
      title: string;
      content: string;
      mood: string;
      folder_id: string | null;
      music: SelectedTrack | null;
      voice_notes: VoiceNoteAttachment[];
      removedVoiceNotes?: VoiceNoteAttachment[];
      wasPrivate: boolean;
    }): Promise<{
      id: string;
      title: string;
      content: string;
      mood: string;
      folder_id: string | null;
      music: SelectedTrack | null;
      voice_notes: VoiceNoteAttachment[];
    }> => {
      const musicPatch = {
        music_track_id: vars.music?.music_track_id ?? null,
        music_track_name: vars.music?.music_track_name ?? null,
        music_artist: vars.music?.music_artist ?? null,
        music_preview_url: vars.music?.music_preview_url ?? null,
        music_artwork_url: vars.music?.music_artwork_url ?? null,
      };
      const wordCount = countWords(vars.content);
      const existing = qc.getQueryData<Entry[]>(["diary", user.id])?.find((e) => e.id === vars.id);
      const fallbackSaved = formatSavedDayAndTime(existing?.created_at || getBrowserNow().iso);
      const savedDay = existing?.saved_day || fallbackSaved.day;
      const savedTime = existing?.saved_time || fallbackSaved.time;

      if (vars.wasPrivate) {
        if (!key) throw new Error("Vault is locked");
        const payload: DiaryEncryptedPayload = {
          t: vars.title,
          c: vars.content,
          m: vars.mood,
          wc: wordCount,
          day: savedDay,
          tm: savedTime,
          mu: vars.music,
          ...(vars.voice_notes.length > 0 ? { vn: vars.voice_notes } : {}),
        };
        const { ct, iv } = await encryptText(key, JSON.stringify(payload));
        const { error } = await supabase
          .from("diary_entries")
          .update({
            title: null,
            mood: null,
            content: ct,
            iv,
            folder_id: vars.folder_id,
            word_count: 0,
            ...NULL_MUSIC_COLUMNS,
          } as never)
          .eq("id", vars.id)
          .eq("user_id", user.id);
        if (error) throw error;
        if (vars.removedVoiceNotes && vars.removedVoiceNotes.length > 0) {
          void deleteUploadedVoiceNotes(vars.removedVoiceNotes);
        }
      } else {
        const { error } = await supabase
          .from("diary_entries")
          .update({
            title: vars.title || null,
            content: vars.content,
            mood: vars.mood || null,
            folder_id: vars.folder_id,
            word_count: wordCount,
            ...musicPatch,
          } as never)
          .eq("id", vars.id)
          .eq("user_id", user.id);
        if (error) throw error;
      }
      return {
        id: vars.id,
        title: vars.title,
        content: vars.content,
        mood: vars.mood,
        folder_id: vars.folder_id,
        music: vars.music,
        voice_notes: vars.wasPrivate ? vars.voice_notes : [],
      };
    },
    onMutate: async (vars) => {
      await qc.cancelQueries({ queryKey: ["diary", user.id] });
      const prevEntries = qc.getQueryData<Entry[]>(["diary", user.id]);
      const wordCount = countWords(vars.content);
      qc.setQueryData<Entry[]>(["diary", user.id], (old) =>
        (old ?? []).map((e) =>
          e.id === vars.id
            ? {
                ...e,
                title: vars.title,
                content: vars.content,
                mood: vars.mood,
                folder_id: vars.folder_id,
                music: vars.music,
                voice_notes: vars.wasPrivate ? vars.voice_notes : e.voice_notes,
                word_count: wordCount,
                decrypting: false,
              }
            : e,
        ),
      );
      toast.success("Entry updated");
      return { prevEntries };
    },
    onError: (e: Error, _vars, context) => {
      if (context?.prevEntries !== undefined) {
        qc.setQueryData(["diary", user.id], context.prevEntries);
      }
      toast.error(e.message);
    },
    onSettled: () => {
      invalidateDiaryQueries();
    },
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const existing = (qc.getQueryData<Entry[]>(["diary", user.id]) ?? []).find(
        (e) => e.id === id,
      );
      if (existing && existing.voice_notes.length > 0) {
        void deleteUploadedVoiceNotes(existing.voice_notes);
      }
      const { error } = await supabase
        .from("diary_entries")
        .delete()
        .eq("id", id)
        .eq("user_id", user.id);
      if (error) throw error;
      return id;
    },
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: ["diary", user.id] });
      const prevEntries = qc.getQueryData<Entry[]>(["diary", user.id]);
      qc.setQueryData<Entry[]>(["diary", user.id], (old) => (old ?? []).filter((e) => e.id !== id));
      toast.success("Entry deleted");
      return { prevEntries };
    },
    onError: (e: Error, _id, context) => {
      if (context?.prevEntries !== undefined) {
        qc.setQueryData(["diary", user.id], context.prevEntries);
      }
      toast.error(e.message);
    },
    onSettled: () => {
      invalidateDiaryQueries();
    },
  });

  const createFolder = useMutation({
    mutationFn: async (vars: {
      id: string;
      name: string;
      parent_id: string | null;
    }): Promise<FolderRow> => {
      if (!key) throw new Error("Vault is locked");
      const encName = await encryptField(key, vars.name);
      const { error } = await supabase.from("diary_folders").insert({
        id: vars.id,
        user_id: user.id,
        name: encName,
        parent_id: vars.parent_id,
      } as never);
      if (error) throw error;
      return { id: vars.id, name: vars.name, parent_id: vars.parent_id };
    },
    onMutate: async (vars) => {
      await qc.cancelQueries({ queryKey: ["diary-folders", user.id] });
      const prevFolders = qc.getQueryData<FolderRow[]>(["diary-folders", user.id]);
      const prevNewFolder = newFolder;
      qc.setQueryData<FolderRow[]>(["diary-folders", user.id], (old) =>
        [...(old ?? []), { id: vars.id, name: vars.name, parent_id: vars.parent_id }].sort((a, b) =>
          a.name.localeCompare(b.name),
        ),
      );
      setNewFolder("");
      return { prevFolders, prevNewFolder };
    },
    onError: (e: Error, _vars, context) => {
      if (context?.prevFolders !== undefined) {
        qc.setQueryData(["diary-folders", user.id], context.prevFolders);
      }
      if (context?.prevNewFolder) {
        setNewFolder(context.prevNewFolder);
      }
      toast.error(e.message);
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["diary-folders"] });
    },
  });

  const deleteFolder = useMutation({
    mutationFn: async (targetFolderId: string) => {
      const { error } = await supabase
        .from("diary_folders")
        .delete()
        .eq("id", targetFolderId)
        .eq("user_id", user.id);
      if (error) throw error;
      return targetFolderId;
    },
    onMutate: async (targetFolderId) => {
      await qc.cancelQueries({ queryKey: ["diary-folders", user.id] });
      const prevFolders = qc.getQueryData<FolderRow[]>(["diary-folders", user.id]);
      const prevFilter = filterFolder;
      qc.setQueryData<FolderRow[]>(["diary-folders", user.id], (old) =>
        (old ?? []).filter((f) => f.id !== targetFolderId),
      );
      setFilterFolder("all");
      toast.success("Folder deleted");
      return { prevFolders, prevFilter };
    },
    onError: (e: Error, _id, context) => {
      if (context?.prevFolders !== undefined) {
        qc.setQueryData(["diary-folders", user.id], context.prevFolders);
      }
      if (context?.prevFilter) {
        setFilterFolder(context.prevFilter);
      }
      toast.error(e.message);
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["diary-folders"] });
      qc.invalidateQueries({ queryKey: ["diary"] });
    },
  });

  const handleDeleteEntry = useCallback((id: string) => remove.mutate(id), [remove]);
  const handleSaveEntry = useCallback(
    (
      id: string,
      wasPrivate: boolean,
      v: {
        title: string;
        content: string;
        mood: string;
        folder_id: string | null;
        music: SelectedTrack | null;
        voice_notes: VoiceNoteAttachment[];
        removedVoiceNotes?: VoiceNoteAttachment[];
      },
    ) => {
      update.mutate({ id, ...v, wasPrivate });
    },
    [update],
  );

  const liveVoiceTextRef = useRef("");

  const voiceRecorder = useVoiceNoteRecorder({
    userId: user.id,
    draftScope: "diary:new",
    vaultKey: key,
    enabled: !!key && !isPublic,
    onLiveTranscript: (liveText) => {
      const prevLive = liveVoiceTextRef.current;
      liveVoiceTextRef.current = liveText;
      setDraft((current) => ({
        ...current,
        content: replaceLiveTranscriptSegment(current.content, prevLive, liveText),
      }));
    },
    onUploaded: (attachment, transcript, replacedLiveTranscript) => {
      const prevLive = replacedLiveTranscript || liveVoiceTextRef.current;
      liveVoiceTextRef.current = "";
      setDraftVoiceNotes((prev) =>
        prev.some((v) => v.id === attachment.id) ? prev : [...prev, attachment],
      );
      if (transcript || prevLive) {
        setDraft((current) => ({
          ...current,
          content: replaceLiveTranscriptSegment(current.content, prevLive, transcript),
        }));
      }
    },
  });

  const handleTranscribeDraftVoiceNote = useCallback(
    async (attachment: VoiceNoteAttachment, onProgress: (done: number, total: number) => void) => {
      if (!key) {
        toast.error("Unlock your vault to transcribe this voice note");
        return;
      }
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        toast.error("Voice transcription requires an internet connection.");
        return;
      }
      try {
        const audioBlob = await loadDecryptedVoiceNoteBlob(attachment, key);
        if (!audioBlob) {
          toast.error("Could not load voice note for transcription.");
          return;
        }
        const transcript = await transcribeVoiceAudioBlob(audioBlob, { onProgress });
        if (!transcript) {
          toast.error("No speech detected in this voice recording.");
          return;
        }
        setDraft((current) => ({
          ...current,
          content: mergeTranscribedText(current.content, transcript),
        }));
        toast.success("Voice note transcribed");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to transcribe voice note.");
      }
    },
    [key, setDraft],
  );

  const handleRemoveDraftVoiceNote = useCallback(
    (voiceId: string) => {
      const target = draftVoiceNotes.find((v) => v.id === voiceId);
      if (target) {
        void deleteUploadedVoiceNotes([target]);
      }
      setDraftVoiceNotes((prev) => prev.filter((v) => v.id !== voiceId));
    },
    [draftVoiceNotes, setDraftVoiceNotes],
  );

  const ocrInputRef = useRef<HTMLInputElement | null>(null);
  const [ocrProgress, setOcrProgress] = useState<{ current: number; total: number } | null>(null);

  const handleHandwritingFiles = useCallback(
    async (files: FileList | null) => {
      if (!files || files.length === 0) return;
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        toast.error("Handwriting recognition requires an internet connection.");
        return;
      }
      const list = Array.from(files).filter((f) => f.type.startsWith("image/"));
      if (list.length === 0) {
        toast.error("Please select one or more image files.");
        return;
      }

      setOcrProgress({ current: 1, total: list.length });
      let accumulated = content;
      let successCount = 0;

      try {
        for (let i = 0; i < list.length; i++) {
          setOcrProgress({ current: i + 1, total: list.length });
          const extracted = await transcribeHandwritingFile(list[i]);
          if (extracted) {
            accumulated = accumulated.trim()
              ? `${accumulated.trimEnd()}\n\n${extracted}`
              : extracted;
            setDraft((current) => ({ ...current, content: accumulated }));
            successCount++;
          }
        }
        if (successCount > 0) {
          toast.success(
            list.length === 1
              ? "Handwriting converted to text"
              : `Converted ${successCount} of ${list.length} pages to text`,
          );
        } else {
          toast.error("No legible handwriting found in the selected image(s).");
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to transcribe handwriting.");
      } finally {
        setOcrProgress(null);
      }
    },
    [content, setDraft],
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="font-hand text-2xl text-sepia">today's page</p>
          <h1 className="font-serif text-4xl text-primary">Diary</h1>
          <p className="mt-1 text-xs uppercase tracking-wide text-muted-foreground">
            post-quantum encrypted
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            const rows = entries.data ?? [];
            if (!rows.length) {
              toast.error("No entries to export yet");
              return;
            }
            const txt = rows
              .map(
                (e) =>
                  `${e.entry_date} — ${e.title || "Untitled"}${e.mood ? `  (feeling: ${e.mood})` : ""}${e.is_public ? "  [public]" : ""}\n${"-".repeat(60)}\n${e.content}\n`,
              )
              .join("\n\n");
            downloadTextFile(`diary-${new Date().toISOString().slice(0, 10)}.txt`, txt);
          }}
          className="flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-3 py-2 text-sm text-primary hover:bg-secondary"
        >
          <Download className="size-4" /> Export
        </button>
      </div>

      <form
        onSubmit={async (e) => {
          e.preventDefault();
          let pendingAttachment: VoiceNoteAttachment | null = null;
          let pendingTranscript = "";
          let pendingReplacedLive = "";
          if (!isPublic && voiceRecorder.hasDraft) {
            const savedVoice = await voiceRecorder.finishAndSave();
            pendingAttachment = savedVoice?.attachment ?? null;
            pendingTranscript = savedVoice?.transcript ?? "";
            pendingReplacedLive = savedVoice?.replacedLiveTranscript ?? "";
          }
          const nextVoiceNotes = isPublic
            ? []
            : pendingAttachment
              ? [...draftVoiceNotes.filter((v) => v.id !== pendingAttachment.id), pendingAttachment]
              : draftVoiceNotes;
          const nextContent =
            !isPublic && (pendingTranscript || pendingReplacedLive)
              ? replaceLiveTranscriptSegment(content, pendingReplacedLive, pendingTranscript)
              : content;
          if (nextContent.trim() || (!isPublic && nextVoiceNotes.length > 0)) {
            const browserNow = getBrowserNow();
            create.mutate({
              id: crypto.randomUUID(),
              entryDate: browserNow.localDate,
              createdAt: browserNow.iso,
              title,
              content: nextContent,
              mood,
              isPublic,
              folderId,
              music,
              voiceNotes: nextVoiceNotes,
              photo,
              optimisticImagePath:
                photo && !isPublic ? `${user.id}/${crypto.randomUUID()}.bin` : null,
            });
          }
        }}
        className="paper-card overflow-hidden"
      >
        <input
          ref={photoInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) {
              if (f.size >= 15 * 1024 * 1024) toast.error("Photo must be smaller than 15 MB");
              else setPhoto(f);
            }
            e.currentTarget.value = "";
          }}
        />
        <input
          ref={ocrInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => {
            void handleHandwritingFiles(e.target.files);
            e.currentTarget.value = "";
          }}
        />

        <RichEditor
          value={content}
          onChange={setContent}
          placeholder="Pour it out..."
          minHeightClass="min-h-[180px]"
          onPhotoClick={!isPublic ? () => photoInputRef.current?.click() : undefined}
          photoLabel={photo ? "Change photo" : "Photo"}
          toolbarRightSlot={
            <>
              {!isPublic && <VoiceMicButton recorder={voiceRecorder} disabled={!key} />}
              <button
                type="button"
                disabled={!!ocrProgress}
                onClick={() => ocrInputRef.current?.click()}
                title="Convert handwritten images to text (supports multiple images)"
                aria-label="Handwriting"
                className="inline-flex items-center justify-center gap-1.5 rounded-md p-1.5 text-sm text-foreground/80 transition hover:bg-secondary hover:text-primary disabled:opacity-50 lg:px-2 lg:py-1"
              >
                {ocrProgress ? (
                  <>
                    <Loader2 className="size-4 animate-spin text-sepia" />
                    <span className="hidden lg:inline">
                      Scanning {ocrProgress.current}/{ocrProgress.total}...
                    </span>
                  </>
                ) : (
                  <>
                    <ScanText className="size-4 text-sepia" />
                    <span className="hidden lg:inline">Handwriting</span>
                  </>
                )}
              </button>
            </>
          }
          subToolbarSlot={!isPublic ? <VoiceRecorderBar recorder={voiceRecorder} /> : undefined}
          bodyClassName="space-y-4 p-6"
          headerSlot={
            <div className="space-y-2">
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Title"
                className="w-full bg-transparent font-serif text-2xl text-primary outline-none placeholder:text-muted-foreground/60 sm:text-3xl"
              />
              <input
                value={mood}
                onChange={(e) => setMood(e.target.value)}
                placeholder="How are you feeling?"
                className="w-full bg-transparent text-sm text-accent outline-none placeholder:text-muted-foreground/60"
              />
            </div>
          }
          footerSlot={
            <div className="space-y-4 pt-2">
              {!isPublic && (
                <VoiceNoteList
                  voiceNotes={draftVoiceNotes}
                  cryptoKey={key}
                  onRemove={handleRemoveDraftVoiceNote}
                  onTranscribe={handleTranscribeDraftVoiceNote}
                />
              )}

              {photoPreview && !isPublic && (
                <div className="relative inline-block">
                  <img
                    src={photoPreview}
                    alt="preview"
                    className="max-h-56 rounded-md border border-border"
                  />
                  <button
                    type="button"
                    onClick={() => setPhoto(null)}
                    className="absolute -right-2 -top-2 rounded-full bg-background p-1 shadow"
                  >
                    <X className="size-4" />
                  </button>
                </div>
              )}

              <MusicSearch selected={music} onChange={setMusic} />

              <div className="flex flex-wrap items-center gap-3 text-sm">
                <label className="flex items-center gap-2">
                  <span className="text-muted-foreground">Visibility</span>
                  <AppSelect
                    value={isPublic ? "public" : "private"}
                    onValueChange={(v) => setIsPublic(v === "public")}
                    options={[
                      { value: "private", label: "Private (encrypted)" },
                      { value: "public", label: "Public · anonymous" },
                    ]}
                  />
                </label>
                <label className="flex items-center gap-2">
                  <span className="text-muted-foreground">Folder</span>
                  <AppSelect
                    value={folderId ?? NONE}
                    onValueChange={(v) => setFolderId(v === NONE ? null : v)}
                    options={[{ value: NONE, label: "— none —" }, ...fOpts]}
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-xs uppercase tracking-wide text-muted-foreground">
                    {(() => {
                      const words = countWords(content);
                      return `${words} ${words === 1 ? "word" : "words"}`;
                    })()}
                  </span>
                  {isPublic && (
                    <span className="text-xs text-muted-foreground">
                      Public entries appear anonymously in the community Feed.
                    </span>
                  )}
                </div>
                <button
                  type="submit"
                  disabled={
                    voiceRecorder.status === "saving" ||
                    (!content.trim() &&
                      (isPublic || (draftVoiceNotes.length === 0 && !voiceRecorder.hasDraft)))
                  }
                  className="rounded-md bg-primary px-5 py-2 text-sm text-primary-foreground disabled:opacity-50"
                >
                  Save entry
                </button>
              </div>
            </div>
          }
        />
      </form>

      <label className="paper-card flex items-center gap-2 px-3 py-2 text-sm">
        <Search className="size-4 text-muted-foreground" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search diary entries..."
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground/60"
        />
        {query && (
          <button type="button" onClick={() => setQuery("")} aria-label="Clear search">
            <X className="size-4 text-muted-foreground" />
          </button>
        )}
      </label>
      <div className="paper-card flex flex-wrap items-center gap-3 p-3 text-sm">
        <div className="flex items-center gap-1.5">
          <Folder className="size-4 text-muted-foreground" />
          <AppSelect
            value={filterFolder}
            onValueChange={(v) => setFilterFolder(v as typeof filterFolder)}
            options={[
              { value: "all", label: "All entries" },
              { value: "none", label: "No folder" },
              ...fOpts,
            ]}
          />
          {filterFolder !== "all" && filterFolder !== "none" && (
            <button
              type="button"
              onClick={() => deleteFolder.mutate(filterFolder)}
              title="Delete selected folder"
              className="rounded p-1.5 text-muted-foreground hover:bg-secondary hover:text-destructive"
            >
              <Trash2 className="size-3.5" />
            </button>
          )}
        </div>
        <label className="flex items-center gap-2">
          <span className="text-muted-foreground">Sort</span>
          <AppSelect
            value={sort}
            onValueChange={(v) => setSort(v as Sort)}
            options={[
              { value: "newest", label: "Newest first" },
              { value: "oldest", label: "Oldest first" },
              { value: "title", label: "Title A–Z" },
            ]}
          />
        </label>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (newFolder.trim()) {
              createFolder.mutate({
                id: crypto.randomUUID(),
                name: newFolder.trim(),
                parent_id: newFolderParent === NONE ? null : newFolderParent,
              });
            }
          }}
          className="flex flex-wrap items-center gap-1 sm:ml-auto"
        >
          <input
            value={newFolder}
            onChange={(e) => setNewFolder(e.target.value)}
            placeholder="New folder"
            className="w-32 rounded-md border border-input bg-card px-2 py-1"
          />
          <AppSelect
            value={newFolderParent}
            onValueChange={setNewFolderParent}
            options={[
              { value: NONE, label: "Top level" },
              ...fOpts.map((o) => ({ value: o.value, label: `inside ${o.label}` })),
            ]}
          />
          <button
            type="submit"
            className="flex items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground"
          >
            <FolderPlus className="size-3.5" /> Add
          </button>
        </form>
      </div>

      <div className="space-y-4">
        {entries.isLoading && <p className="font-hand text-sepia">opening your pages...</p>}
        {entries.data?.length === 0 && (
          <p className="text-muted-foreground">Your diary is a blank page. Start above.</p>
        )}
        {filteredSorted.map((e) => (
          <DiaryCard
            key={e.id}
            userId={user.id}
            entry={e}
            folderOpts={fOpts}
            cryptoKey={key}
            onDelete={handleDeleteEntry}
            onSave={handleSaveEntry}
          />
        ))}
      </div>
    </div>
  );
}

const SAFE_DIARY_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

function DiaryImage({
  path,
  encrypted,
  cryptoKey,
}: {
  path: string;
  encrypted: boolean;
  cryptoKey: CryptoKey | null;
}) {
  const [src, setSrc] = useState<string | null>(() => peekDecryptedMediaUrl("gallery", path, null));

  useEffect(() => {
    const cached = peekDecryptedMediaUrl("gallery", path, null);
    if (cached) {
      setSrc(cached);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        if (encrypted && !cryptoKey) return;
        const { data: signed } = await supabase.storage
          .from("gallery")
          .createSignedUrl(path, 60 * 60);
        if (cancelled) return;
        if (!encrypted) {
          const url = await fetchStorageUrlWithOfflineCache("gallery", path, signed?.signedUrl);
          if (!cancelled && url) {
            setDecryptedMediaUrl("gallery", path, null, url);
            setSrc(url);
          }
          return;
        }
        const { data: meta } = await supabase
          .from("gallery_images")
          .select("iv,mime" as never)
          .eq("storage_path", path)
          .maybeSingle();
        const row = meta as unknown as { iv: string | null; mime: string | null } | null;
        if (!row?.iv || !cryptoKey) {
          return;
        }
        const ct = await fetchStorageBytesWithOfflineCache("gallery", path, signed?.signedUrl);
        if (!ct || cancelled) return;
        const pt = await decryptBytes(cryptoKey, ct, row.iv);
        const safeMime = row.mime && SAFE_DIARY_MIMES.has(row.mime) ? row.mime : "image/jpeg";
        const objectUrl = URL.createObjectURL(new Blob([pt], { type: safeMime }));
        setDecryptedMediaUrl("gallery", path, null, objectUrl);
        if (!cancelled) setSrc(objectUrl);
      } catch {
        // unreadable image
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path, encrypted, cryptoKey]);

  if (!src) return null;
  return (
    <img
      src={src}
      alt=""
      className="mt-4 max-h-96 rounded-md border border-border"
      loading="lazy"
    />
  );
}

const DiaryCard = memo(function DiaryCard({
  userId,
  entry: e,
  folderOpts,
  cryptoKey,
  onDelete,
  onSave,
}: {
  userId: string;
  entry: Entry;
  folderOpts: { value: string; label: string }[];
  cryptoKey: CryptoKey | null;
  onDelete: (id: string) => void;
  onSave: (
    id: string,
    wasPrivate: boolean,
    v: {
      title: string;
      content: string;
      mood: string;
      folder_id: string | null;
      music: SelectedTrack | null;
      voice_notes: VoiceNoteAttachment[];
      removedVoiceNotes?: VoiceNoteAttachment[];
    },
  ) => void;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [eTitle, setETitle] = useState(e.title);
  const [eContent, setEContent] = useState(e.content);
  const [eMood, setEMood] = useState(e.mood);
  const [eFolder, setEFolder] = useState<string | null>(e.folder_id);
  const [eMusic, setEMusic] = useState<SelectedTrack | null>(e.music);
  const [eVoiceNotes, setEVoiceNotes] = useState<VoiceNoteAttachment[]>(e.voice_notes);
  const pendingRemovedVoiceNotesRef = useRef<VoiceNoteAttachment[]>([]);
  const [confirmDel, setConfirmDel] = useState(false);
  const cardOcrInputRef = useRef<HTMLInputElement | null>(null);
  const [cardOcrProgress, setCardOcrProgress] = useState<{ current: number; total: number } | null>(
    null,
  );
  const pv = useMemo(() => previewText(e.content, 220), [e.content]);
  const long = pv.truncated || !!e.image_path;

  const cardLiveVoiceTextRef = useRef("");

  useEffect(() => {
    if (!editing) {
      cardLiveVoiceTextRef.current = "";
    }
  }, [editing]);

  const cardVoiceRecorder = useVoiceNoteRecorder({
    userId,
    draftScope: `diary:${e.id}`,
    vaultKey: cryptoKey,
    enabled: editing && !e.is_public && !!cryptoKey,
    onLiveTranscript: (liveText) => {
      const prevLive = cardLiveVoiceTextRef.current;
      cardLiveVoiceTextRef.current = liveText;
      setEContent((prev) => replaceLiveTranscriptSegment(prev, prevLive, liveText));
    },
    onUploaded: (attachment, transcript, replacedLiveTranscript) => {
      const prevLive = replacedLiveTranscript || cardLiveVoiceTextRef.current;
      cardLiveVoiceTextRef.current = "";
      setEVoiceNotes((prev) =>
        prev.some((v) => v.id === attachment.id) ? prev : [...prev, attachment],
      );
      if (transcript || prevLive) {
        setEContent((prev) => replaceLiveTranscriptSegment(prev, prevLive, transcript));
      }
    },
  });

  const handleCardTranscribeVoiceNote = useCallback(
    async (attachment: VoiceNoteAttachment, onProgress: (done: number, total: number) => void) => {
      if (!cryptoKey) {
        toast.error("Unlock your vault to transcribe this voice note");
        return;
      }
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        toast.error("Voice transcription requires an internet connection.");
        return;
      }
      try {
        const audioBlob = await loadDecryptedVoiceNoteBlob(attachment, cryptoKey);
        if (!audioBlob) {
          toast.error("Could not load voice note for transcription.");
          return;
        }
        const transcript = await transcribeVoiceAudioBlob(audioBlob, { onProgress });
        if (!transcript) {
          toast.error("No speech detected in this voice recording.");
          return;
        }
        if (editing) {
          setEContent((prev) => mergeTranscribedText(prev, transcript));
          toast.success("Voice note transcribed");
        } else {
          const nextContent = mergeTranscribedText(e.content, transcript);
          setEContent(nextContent);
          onSave(e.id, !e.is_public, {
            title: e.title,
            content: nextContent,
            mood: e.mood,
            folder_id: e.folder_id,
            music: e.music,
            voice_notes: e.voice_notes,
            removedVoiceNotes: [],
          });
          setOpen(true);
          toast.success("Voice note transcribed and added to entry");
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to transcribe voice note.");
      }
    },
    [cryptoKey, e, editing, onSave],
  );

  const handleCardRemoveVoiceNote = useCallback(
    (voiceId: string) => {
      const target = eVoiceNotes.find((v) => v.id === voiceId);
      if (target) {
        pendingRemovedVoiceNotesRef.current.push(target);
      }
      setEVoiceNotes((prev) => prev.filter((v) => v.id !== voiceId));
    },
    [eVoiceNotes],
  );

  const handleCardHandwritingFiles = useCallback(
    async (files: FileList | null) => {
      if (!files || files.length === 0) return;
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        toast.error("Handwriting recognition requires an internet connection.");
        return;
      }
      const list = Array.from(files).filter((f) => f.type.startsWith("image/"));
      if (list.length === 0) {
        toast.error("Please select one or more image files.");
        return;
      }

      setCardOcrProgress({ current: 1, total: list.length });
      let accumulated = eContent;
      let successCount = 0;

      try {
        for (let i = 0; i < list.length; i++) {
          setCardOcrProgress({ current: i + 1, total: list.length });
          const extracted = await transcribeHandwritingFile(list[i]);
          if (extracted) {
            accumulated = accumulated.trim()
              ? `${accumulated.trimEnd()}\n\n${extracted}`
              : extracted;
            setEContent(accumulated);
            successCount++;
          }
        }
        if (successCount > 0) {
          toast.success(
            list.length === 1
              ? "Handwriting converted to text"
              : `Converted ${successCount} of ${list.length} pages to text`,
          );
        } else {
          toast.error("No legible handwriting found in the selected image(s).");
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to transcribe handwriting.");
      } finally {
        setCardOcrProgress(null);
      }
    },
    [eContent],
  );

  if (editing) {
    return (
      <article className="paper-card overflow-hidden">
        <input
          ref={cardOcrInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(ev) => {
            void handleCardHandwritingFiles(ev.target.files);
            ev.currentTarget.value = "";
          }}
        />
        <RichEditor
          value={eContent}
          onChange={setEContent}
          placeholder="Pour it out..."
          minHeightClass="min-h-[180px]"
          toolbarRightSlot={
            <>
              {!e.is_public && (
                <VoiceMicButton recorder={cardVoiceRecorder} disabled={!cryptoKey} />
              )}
              <button
                type="button"
                disabled={!!cardOcrProgress}
                onClick={() => cardOcrInputRef.current?.click()}
                title="Convert handwritten images to text (supports multiple images)"
                aria-label="Handwriting"
                className="inline-flex items-center justify-center gap-1.5 rounded-md p-1.5 text-sm text-foreground/80 transition hover:bg-secondary hover:text-primary disabled:opacity-50 lg:px-2 lg:py-1"
              >
                {cardOcrProgress ? (
                  <>
                    <Loader2 className="size-4 animate-spin text-sepia" />
                    <span className="hidden lg:inline">
                      Scanning {cardOcrProgress.current}/{cardOcrProgress.total}...
                    </span>
                  </>
                ) : (
                  <>
                    <ScanText className="size-4 text-sepia" />
                    <span className="hidden lg:inline">Handwriting</span>
                  </>
                )}
              </button>
            </>
          }
          subToolbarSlot={
            !e.is_public ? <VoiceRecorderBar recorder={cardVoiceRecorder} /> : undefined
          }
          bodyClassName="space-y-3 p-6"
          headerSlot={
            <div className="space-y-2">
              <input
                value={eTitle}
                onChange={(ev) => setETitle(ev.target.value)}
                placeholder="Title"
                className="w-full bg-transparent font-serif text-2xl text-primary outline-none"
              />
              <input
                value={eMood}
                onChange={(ev) => setEMood(ev.target.value)}
                placeholder="How are you feeling?"
                className="w-full bg-transparent text-sm text-accent outline-none"
              />
            </div>
          }
          footerSlot={
            <div className="space-y-3 pt-2">
              {!e.is_public && (
                <VoiceNoteList
                  voiceNotes={eVoiceNotes}
                  cryptoKey={cryptoKey}
                  onRemove={handleCardRemoveVoiceNote}
                  onTranscribe={handleCardTranscribeVoiceNote}
                />
              )}
              <MusicSearch selected={eMusic} onChange={setEMusic} />
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <label className="flex items-center gap-2">
                  <span className="text-muted-foreground">Folder</span>
                  <AppSelect
                    value={eFolder ?? NONE}
                    onValueChange={(v) => setEFolder(v === NONE ? null : v)}
                    options={[{ value: NONE, label: "— none —" }, ...folderOpts]}
                  />
                </label>
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-3">
                <span className="text-xs uppercase tracking-wide text-muted-foreground">
                  {(() => {
                    const words = countWords(eContent);
                    return `${words} ${words === 1 ? "word" : "words"}`;
                  })()}
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      pendingRemovedVoiceNotesRef.current = [];
                      setEditing(false);
                    }}
                    className="flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-sm"
                  >
                    <X className="size-4" /> Cancel
                  </button>
                  <button
                    type="button"
                    disabled={cardVoiceRecorder.status === "saving"}
                    onClick={async () => {
                      let pendingAttachment: VoiceNoteAttachment | null = null;
                      let pendingTranscript = "";
                      let pendingReplacedLive = "";
                      if (!e.is_public && cardVoiceRecorder.hasDraft) {
                        const savedVoice = await cardVoiceRecorder.finishAndSave();
                        pendingAttachment = savedVoice?.attachment ?? null;
                        pendingTranscript = savedVoice?.transcript ?? "";
                        pendingReplacedLive = savedVoice?.replacedLiveTranscript ?? "";
                      }
                      const nextVoiceNotes = e.is_public
                        ? []
                        : pendingAttachment
                          ? [
                              ...eVoiceNotes.filter((v) => v.id !== pendingAttachment.id),
                              pendingAttachment,
                            ]
                          : eVoiceNotes;
                      const nextContent =
                        !e.is_public && (pendingTranscript || pendingReplacedLive)
                          ? replaceLiveTranscriptSegment(
                              eContent,
                              pendingReplacedLive,
                              pendingTranscript,
                            )
                          : eContent;
                      const removed = pendingRemovedVoiceNotesRef.current;
                      pendingRemovedVoiceNotesRef.current = [];
                      onSave(e.id, !e.is_public, {
                        title: eTitle,
                        content: nextContent,
                        mood: eMood,
                        folder_id: eFolder,
                        music: eMusic,
                        voice_notes: nextVoiceNotes,
                        removedVoiceNotes: removed,
                      });
                      setEditing(false);
                    }}
                    className="flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
                  >
                    <Check className="size-4" /> Save
                  </button>
                </div>
              </div>
            </div>
          }
        />
      </article>
    );
  }

  return (
    <article className="paper-card p-6">
      <header className="flex items-baseline justify-between gap-3">
        <button
          onClick={() => setOpen((o) => !o)}
          className="text-left font-serif text-xl text-primary hover:underline underline-offset-4"
        >
          {e.decrypting ? (
            <span className="inline-block h-5 w-40 animate-pulse rounded bg-secondary/70 align-middle" />
          ) : (
            e.title || "Untitled"
          )}
        </button>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-hand text-sepia">
            {e.saved_day ? `${e.saved_day}, ` : ""}
            {new Date(e.entry_date).toLocaleDateString(undefined, {
              month: "long",
              day: "numeric",
              year: "numeric",
            })}
            {e.saved_time ? ` · ${e.saved_time}` : ""}
          </span>
          {!e.decrypting && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {(e.word_count ?? countWords(e.content)).toLocaleString()}{" "}
              {(e.word_count ?? countWords(e.content)) === 1 ? "word" : "words"}
            </span>
          )}
          <span
            title={e.is_public ? "Public · anonymous" : "Private"}
            className="text-muted-foreground"
          >
            {e.is_public ? <Globe className="size-4" /> : <Lock className="size-4" />}
          </span>
          {!e.decrypting && (
            <button
              onClick={() => {
                setETitle(e.title);
                setEContent(e.content);
                setEMood(e.mood);
                setEFolder(e.folder_id);
                setEMusic(e.music);
                setEVoiceNotes(e.voice_notes);
                pendingRemovedVoiceNotesRef.current = [];
                setEditing(true);
              }}
              className="text-muted-foreground hover:text-primary"
              aria-label="Edit"
            >
              <Pencil className="size-4" />
            </button>
          )}
          <button
            onClick={() => setConfirmDel(true)}
            className="text-muted-foreground hover:text-destructive"
            aria-label="Delete"
          >
            <Trash2 className="size-4" />
          </button>
        </div>
      </header>
      {e.decrypting ? (
        <div
          className="mt-3 space-y-2 cursor-pointer"
          onClick={() => prioritizeProgressiveItem(`diary:${userId}`, e.id)}
        >
          <div className="h-3.5 w-5/6 animate-pulse rounded bg-secondary/55" />
          <div className="h-3.5 w-2/3 animate-pulse rounded bg-secondary/45" />
        </div>
      ) : (
        <>
          {e.mood && <p className="mt-1 text-sm text-accent">Feeling: {e.mood}</p>}
          {e.content && (
            <div className="mt-3 break-words">
              <RichText>{open ? e.content : pv.text}</RichText>
            </div>
          )}
          {!e.is_public && e.voice_notes.length > 0 && (
            <VoiceNoteList
              voiceNotes={e.voice_notes}
              cryptoKey={cryptoKey}
              className="mt-3 space-y-2"
            />
          )}
        </>
      )}
      {open && e.image_path && (
        <DiaryImage path={e.image_path} encrypted={!e.is_public} cryptoKey={cryptoKey} />
      )}
      {e.music?.music_preview_url && (
        <MusicPlayer
          track={{
            music_track_name: e.music.music_track_name,
            music_artist: e.music.music_artist,
            music_preview_url: e.music.music_preview_url,
            music_artwork_url: e.music.music_artwork_url,
          }}
        />
      )}
      {long && (
        <button
          onClick={() => setOpen((o) => !o)}
          className="mt-2 text-sm text-accent hover:text-primary"
        >
          {open ? "Show less" : "Read more"}
        </button>
      )}
      <ConfirmDialog
        open={confirmDel}
        onOpenChange={setConfirmDel}
        title="Delete this diary entry?"
        description="This can't be undone."
        confirmText="Delete entry"
        onConfirm={() => {
          onDelete(e.id);
          setConfirmDel(false);
        }}
      />
    </article>
  );
});

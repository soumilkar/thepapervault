import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useVault } from "@/lib/vault";
import { decryptText, peekCachedDecryptedText } from "@/lib/crypto";
import {
  mergeProgressiveBatch,
  runScopedSerialDecryption,
  sortMostRecentFirst,
} from "@/lib/progressive-decrypt";

export type DiaryMetricRow = {
  id: string;
  entry_date: string;
  word_count: number | null;
  decrypting?: boolean;
};

type RawMetricRow = {
  id: string;
  entry_date: string;
  created_at?: string | null;
  content: string;
  iv: string | null;
  is_public: boolean;
  word_count: number | null;
};

function countWords(s: string) {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

export function useDiaryMetrics(userId: string) {
  const { key } = useVault();
  const qc = useQueryClient();

  return useQuery({
    enabled: !!key,
    queryKey: ["diary-metrics", userId],
    queryFn: async (): Promise<DiaryMetricRow[]> => {
      const { data, error } = await supabase
        .from("diary_entries")
        .select("id,entry_date,created_at,content,iv,is_public,word_count")
        .eq("user_id", userId)
        .order("entry_date", { ascending: false })
        .order("created_at", { ascending: false });
      if (error) throw error;

      const sortedRows = sortMostRecentFirst(
        (data ?? []) as RawMetricRow[],
        (r) => r.created_at || r.entry_date,
      );

      const handle = await runScopedSerialDecryption<RawMetricRow, DiaryMetricRow>(
        `diary-metrics:${userId}`,
        {
          items: sortedRows,
          getId: (r) => r.id,
          initialCount: 4,
          initialBudgetMs: 18,
          flushEvery: 4,
          flushIntervalMs: 80,
          isInstant: (r) =>
            !r.iv || !key || peekCachedDecryptedText(key, r.content, r.iv) !== undefined,
          makePlaceholder: (r) => ({
            id: r.id,
            entry_date: r.entry_date,
            word_count: r.word_count ?? 0,
            decrypting: Boolean(r.iv && key),
          }),
          decryptItem: async (r) => {
            if (r.iv && key) {
              try {
                const plain = await decryptText(key, r.content, r.iv);
                const obj = JSON.parse(plain) as { c?: string; wc?: number };
                const wc = typeof obj.wc === "number" ? obj.wc : countWords(obj.c ?? "");
                return {
                  id: r.id,
                  entry_date: r.entry_date,
                  word_count: wc,
                  decrypting: false,
                };
              } catch {
                return {
                  id: r.id,
                  entry_date: r.entry_date,
                  word_count: r.word_count ?? 0,
                  decrypting: false,
                };
              }
            }
            return {
              id: r.id,
              entry_date: r.entry_date,
              word_count: r.word_count || countWords(r.content || ""),
              decrypting: false,
            };
          },
          onBatch: (batch) => {
            qc.setQueryData<DiaryMetricRow[]>(["diary-metrics", userId], (prev) =>
              mergeProgressiveBatch(prev, batch, (item) => Boolean(item.decrypting)),
            );
          },
        },
      );

      return handle.initialItems;
    },
  });
}

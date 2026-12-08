import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Send } from "lucide-react";
import { toast } from "sonner";
import { Markdown } from "@/components/Markdown";
import { supabase } from "@/integrations/supabase/client";
import { useVault } from "@/lib/vault";
import { decryptText, encryptText, peekCachedDecryptedText } from "@/lib/crypto";
import {
  cancelProgressiveScope,
  mergeProgressiveBatch,
  runScopedSerialDecryption,
} from "@/lib/progressive-decrypt";
import { decryptStreamChunk, postEncryptedCompanionRequest } from "@/lib/companion-transport";
import { CHAT_MESSAGES_UPDATED, CHAT_SESSIONS_UPDATED } from "./chat";
import { useBrowserDraft } from "@/lib/browser-drafts";
import {
  formatBrowserFullDateTime,
  getBrowserNow,
  getChatGapSeparatorLabel,
  toBrowserLocalDate,
} from "@/lib/browser-time";
import { buildSmartVectorDiaryContext, type DecodedDiaryEntry } from "@/lib/diary-vectors";

export const Route = createFileRoute("/app/chat/$sessionId")({
  component: SessionChat,
});

type Msg = {
  id?: string;
  role: "user" | "assistant";
  content: string;
  createdAt?: string;
  decrypting?: boolean;
};

const PROMPTS = [
  "I just need a soft, comforting place to rest my thoughts today.",
  "Help me feel a little lighter about what's been on my mind lately.",
  "What gentle patterns or bright spots do you notice in my recent entries?",
  "Give me a cozy, low-pressure reflection prompt for tonight.",
];

function isoDay(d: Date) {
  return toBrowserLocalDate(d);
}

async function buildContext(
  userId: string,
  key: CryptoKey | null,
  startDate: string,
  endDate: string,
  userQuery: string,
  recentConversationText: string,
): Promise<string> {
  if (!key) return "";
  type DiaryRow = { content: string; iv: string | null; entry_date: string };

  const diary = await supabase
    .from("diary_entries")
    .select("content,iv,entry_date" as never)
    .eq("user_id", userId)
    .gte("entry_date", startDate)
    .lte("entry_date", endDate)
    .order("entry_date", { ascending: false })
    .limit(60);

  const diaryRows = (diary.data ?? []) as unknown as DiaryRow[];
  const CONTEXT_BUDGET = 60_000;

  const diaryDecoded = (
    await Promise.all(
      diaryRows.map(async (row): Promise<DecodedDiaryEntry | null> => {
        if (row.iv && key) {
          try {
            const plain = await decryptText(key, row.content, row.iv);
            const obj = JSON.parse(plain) as { t?: string; c?: string; m?: string };
            return {
              entryDate: row.entry_date,
              title: obj.t || "Untitled",
              content: obj.c ?? "",
              mood: obj.m,
            };
          } catch {
            return null;
          }
        }
        return null;
      }),
    )
  ).filter((item): item is DecodedDiaryEntry => item !== null);

  let combined = buildSmartVectorDiaryContext(
    diaryDecoded,
    userQuery,
    recentConversationText,
    startDate,
    endDate,
  ).formattedText;

  if (combined.length > CONTEXT_BUDGET) {
    combined = `${combined.slice(0, CONTEXT_BUDGET)}\n\n(older entries trimmed to fit)`;
  }
  return combined;
}

function isCorruptedWarmupMessage(content: string): boolean {
  const trimmed = content.trimStart().toLowerCase();
  return (
    content.includes('sessionStorage.setItem("warmup_') ||
    content.includes('sessionStorage.removeItem("warmup_') ||
    content.includes('window.parent.postMessage({ type: "warmup') ||
    trimmed.startsWith("<!doctype html") ||
    trimmed.startsWith("<html")
  );
}

const EXTERNAL_KB_STORAGE_KEY = "papervault:external-keyboard-attached";

function isDesktopComputer(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isMobileOrTabletUA =
    /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet/i.test(ua);
  // iPadOS 13+ reports MacIntel with multi-touch points
  const isIPadOS = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  if (isMobileOrTabletUA || isIPadOS) return false;
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
}

function isExternalKeyboardDetected(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return sessionStorage.getItem(EXTERNAL_KB_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function setExternalKeyboardDetected(attached: boolean) {
  if (typeof window === "undefined") return;
  try {
    if (attached) {
      sessionStorage.setItem(EXTERNAL_KB_STORAGE_KEY, "1");
    } else {
      sessionStorage.removeItem(EXTERNAL_KB_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function shouldKeepCompanionInputFocused(): boolean {
  return isDesktopComputer() || isExternalKeyboardDetected();
}

function isOtherInteractiveField(
  el: Element | null,
  companionInput: HTMLInputElement | null,
): boolean {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (el === companionInput) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if ((el as HTMLElement).isContentEditable) return true;
  // Keep focus inside open Radix Select / Popover / Dialog menus while user interacts with them
  if (
    el.closest('[role="listbox"]') ||
    el.closest('[role="dialog"]') ||
    el.closest('[role="menu"]') ||
    el.closest("[data-radix-popper-content-wrapper]")
  ) {
    return true;
  }
  return false;
}

function SessionChat() {
  const { user, profileDisplayName } = Route.useRouteContext();
  const { sessionId } = Route.useParams();
  const { key } = useVault();
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput, clearDraft] = useBrowserDraft(
    `papervault:companion-draft:${user.id}:${sessionId}`,
    "",
  );
  const [loading, setLoading] = useState(false);
  const [hydrating, setHydrating] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const latestAssistantRef = useRef<HTMLDivElement>(null);
  const incomingReplySlotRef = useRef<HTMLParagraphElement>(null);

  const formRef = useRef<HTMLFormElement>(null);
  const pendingMiddleAlignRef = useRef(false);
  const scrollAnimFrameRef = useRef<number | null>(null);

  const stopScrollAnimation = useCallback(() => {
    if (scrollAnimFrameRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(scrollAnimFrameRef.current);
      scrollAnimFrameRef.current = null;
    }
  }, []);

  const updateBottomSpacer = useCallback(() => {
    const spacerEl = bottomRef.current;
    if (!spacerEl || typeof window === "undefined") return;

    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
    const messageGap = 16.5;
    const formRect = formRef.current?.getBoundingClientRect();
    const inputClearance = formRect
      ? Math.max(72.5, layoutHeight - formRect.top + messageGap)
      : 88.5;

    const mainEl = spacerEl.closest("main");
    const currentSpacerHeight = spacerEl.getBoundingClientRect().height;
    const activeEl = incomingReplySlotRef.current ?? latestAssistantRef.current;

    let desiredBelowActive = inputClearance;
    let fixedTailBelowActive = 40;

    if (activeEl && mainEl) {
      const activeRect = activeEl.getBoundingClientRect();
      const mainRect = mainEl.getBoundingClientRect();
      fixedTailBelowActive = Math.max(0, mainRect.bottom - currentSpacerHeight - activeRect.bottom);

      const targetY = Math.round(viewportHeight / 2);
      const neededForMiddle = Math.ceil(layoutHeight - targetY - activeRect.height);
      desiredBelowActive = Math.max(inputClearance, neededForMiddle);
    } else if (mainEl) {
      fixedTailBelowActive =
        Math.round(parseFloat(window.getComputedStyle(mainEl).paddingBottom) || 0) || 40;
    }

    const spacerHeight = Math.max(
      0,
      Math.round((desiredBelowActive - fixedTailBelowActive) * 2) / 2,
    );
    spacerEl.style.height = `${spacerHeight}px`;
  }, []);

  const getDesiredMiddleScrollTop = useCallback((): number | null => {
    if (typeof window === "undefined") return null;
    const activeEl = incomingReplySlotRef.current ?? latestAssistantRef.current;
    if (!activeEl) return null;
    const rect = activeEl.getBoundingClientRect();
    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    const targetY = Math.round(viewportHeight / 2);
    return Math.max(0, Math.round(window.scrollY + rect.top - targetY));
  }, []);

  const startMiddleAlignScroll = useCallback(() => {
    if (typeof window === "undefined") return;
    pendingMiddleAlignRef.current = true;
    stopScrollAnimation();

    scrollAnimFrameRef.current = window.requestAnimationFrame(() => {
      updateBottomSpacer();
      const initialTarget = getDesiredMiddleScrollTop();
      if (initialTarget === null) {
        scrollAnimFrameRef.current = null;
        return;
      }
      const startY = window.scrollY;
      if (Math.abs(initialTarget - startY) <= 1) {
        scrollAnimFrameRef.current = null;
        return;
      }
      const startTime = performance.now();
      const durationMs = 260;

      const step = (now: number) => {
        if (!pendingMiddleAlignRef.current) {
          scrollAnimFrameRef.current = null;
          return;
        }
        updateBottomSpacer();
        const liveTarget = getDesiredMiddleScrollTop() ?? initialTarget;
        const elapsed = now - startTime;
        const progress = Math.min(1, Math.max(0, elapsed / durationMs));
        const eased = 1 - Math.pow(1 - progress, 3);
        const nextY = Math.round(startY + (liveTarget - startY) * eased);
        window.scrollTo(0, nextY);

        if (progress < 1) {
          scrollAnimFrameRef.current = window.requestAnimationFrame(step);
        } else {
          window.scrollTo(0, liveTarget);
          scrollAnimFrameRef.current = null;
        }
      };

      scrollAnimFrameRef.current = window.requestAnimationFrame(step);
    });
  }, [getDesiredMiddleScrollTop, stopScrollAnimation, updateBottomSpacer]);

  const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useIsomorphicLayoutEffect(() => {
    updateBottomSpacer();

    if (pendingMiddleAlignRef.current && scrollAnimFrameRef.current === null) {
      const desiredTop = getDesiredMiddleScrollTop();
      if (desiredTop !== null && Math.abs(window.scrollY - desiredTop) > 1) {
        window.scrollTo(0, desiredTop);
      }
      const lastMsg = messages.at(-1);
      if (lastMsg?.role === "assistant" && lastMsg.content.trim().length > 0) {
        pendingMiddleAlignRef.current = false;
      }
    }
  }, [getDesiredMiddleScrollTop, updateBottomSpacer, messages, loading, hydrating]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            updateBottomSpacer();
          })
        : null;
    if (ro) {
      if (formRef.current) ro.observe(formRef.current);
      if (incomingReplySlotRef.current) ro.observe(incomingReplySlotRef.current);
      if (latestAssistantRef.current) ro.observe(latestAssistantRef.current);
    }
    const handleViewportChange = () => {
      updateBottomSpacer();
      if (pendingMiddleAlignRef.current && scrollAnimFrameRef.current === null) {
        const desiredTop = getDesiredMiddleScrollTop();
        if (desiredTop !== null && Math.abs(window.scrollY - desiredTop) > 1) {
          window.scrollTo(0, desiredTop);
        }
      }
    };
    const cancelMiddleAlign = () => {
      pendingMiddleAlignRef.current = false;
      stopScrollAnimation();
    };
    window.addEventListener("resize", handleViewportChange);
    window.visualViewport?.addEventListener("resize", handleViewportChange);
    window.addEventListener("wheel", cancelMiddleAlign, { passive: true });
    window.addEventListener("touchmove", cancelMiddleAlign, { passive: true });
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", handleViewportChange);
      window.visualViewport?.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("wheel", cancelMiddleAlign);
      window.removeEventListener("touchmove", cancelMiddleAlign);
    };
  }, [
    getDesiredMiddleScrollTop,
    stopScrollAnimation,
    updateBottomSpacer,
    messages.length,
    loading,
  ]);

  useEffect(() => {
    return () => {
      stopScrollAnimation();
    };
  }, [stopScrollAnimation]);

  const focusCompanionInputIfHardwareKeyboard = useCallback(() => {
    if (!shouldKeepCompanionInputFocused()) return;
    const inputEl = inputRef.current;
    if (!inputEl) return;
    if (isOtherInteractiveField(document.activeElement, inputEl)) return;
    const selection = window.getSelection();
    if (selection && selection.toString().trim().length > 0) return;
    inputEl.focus({ preventScroll: true });
  }, []);

  // Detect external physical keyboard on mobile/tablet and keep input focused on computer / external keyboard
  useEffect(() => {
    focusCompanionInputIfHardwareKeyboard();

    const handleKeyDown = (e: KeyboardEvent) => {
      const inputEl = inputRef.current;
      if (!inputEl) return;

      const active = document.activeElement;
      const inOtherField = isOtherInteractiveField(active, inputEl);

      // Physical key pressed when no input is focused -> definitely a hardware/external keyboard
      if (active !== inputEl && !inOtherField && e.key !== "Unidentified" && e.keyCode !== 229) {
        setExternalKeyboardDetected(true);
      } else if (
        active === inputEl &&
        Boolean(e.code) &&
        e.keyCode !== 229 &&
        (!window.visualViewport || window.visualViewport.height >= window.innerHeight * 0.82)
      ) {
        // Hardware key code while visualViewport is full height (no on-screen soft keyboard covering screen)
        setExternalKeyboardDetected(true);
      }

      if (inOtherField) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Redirect typing keys or Backspace directly into the Companion input box
      const isPrintableKey = e.key.length === 1;
      const isBackspace = e.key === "Backspace";
      if ((isPrintableKey || isBackspace) && document.activeElement !== inputEl) {
        inputEl.focus({ preventScroll: true });
      }
    };

    const handleVisualViewportResize = () => {
      if (isDesktopComputer() || !window.visualViewport) return;
      // If the visual viewport shrinks significantly while the input is focused, the on-screen virtual keyboard opened
      if (
        document.activeElement === inputRef.current &&
        window.visualViewport.height < window.innerHeight * 0.78
      ) {
        setExternalKeyboardDetected(false);
      }
    };

    const handleWindowFocus = () => {
      focusCompanionInputIfHardwareKeyboard();
    };

    const handleDocumentClick = (e: MouseEvent) => {
      if (!shouldKeepCompanionInputFocused()) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (
        target.closest(
          'input, textarea, select, button, a, label, [role="button"], [role="combobox"], [role="listbox"], [role="dialog"], [data-radix-popper-content-wrapper]',
        )
      ) {
        return;
      }
      requestAnimationFrame(() => {
        focusCompanionInputIfHardwareKeyboard();
      });
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("focus", handleWindowFocus);
    document.addEventListener("click", handleDocumentClick);
    window.visualViewport?.addEventListener("resize", handleVisualViewportResize);

    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("focus", handleWindowFocus);
      document.removeEventListener("click", handleDocumentClick);
      window.visualViewport?.removeEventListener("resize", handleVisualViewportResize);
    };
  }, [focusCompanionInputIfHardwareKeyboard, sessionId]);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      requestAnimationFrame(() => {
        updateBottomSpacer();
        const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
        const maxTop = Math.max(0, document.documentElement.scrollHeight - layoutHeight);
        if (maxTop > 0) {
          window.scrollTo({ top: maxTop, behavior });
        }
      });
    },
    [updateBottomSpacer],
  );

  const today = useMemo(() => new Date(), []);
  const monthAgo = useMemo(() => new Date(today.getTime() - 30 * 24 * 3600 * 1000), [today]);
  const [startDate, setStartDate] = useState<string>(isoDay(monthAgo));
  const [endDate, setEndDate] = useState<string>(isoDay(today));

  // Scroll to bottom only when opening a session, not while the AI streams or finishes its reply
  const didInitialScrollRef = useRef(false);
  useEffect(() => {
    didInitialScrollRef.current = false;
    pendingMiddleAlignRef.current = false;
    stopScrollAnimation();
  }, [sessionId, stopScrollAnimation]);

  useEffect(() => {
    if (hydrating || didInitialScrollRef.current) return;
    didInitialScrollRef.current = true;
    if (messages.length > 0) {
      scrollToBottom("auto");
    }
  }, [hydrating, messages.length, scrollToBottom]);

  const loadingRef = useRef(false);
  useEffect(() => {
    loadingRef.current = loading;
  }, [loading]);

  const fetchSessionMessages = useCallback(async (): Promise<Msg[] | null> => {
    const { data, error } = await supabase
      .from("chat_messages")
      .select("id,role,content,iv,created_at")
      .eq("session_id", sessionId)
      .eq("user_id", user.id)
      .order("created_at", { ascending: true });
    if (error) return null;

    type RawChatMsg = {
      id: string;
      role: string;
      content: string;
      iv: string | null;
      created_at: string;
    };
    const rawAsc = (data ?? []) as RawChatMsg[];
    // Prioritize newest messages first (bottom of the chat) so latest conversation appears immediately
    const newestFirstIds = [...rawAsc].reverse().map((r) => r.id);

    const handle = await runScopedSerialDecryption<RawChatMsg, Msg & { id: string }>(
      `chat-messages:${sessionId}`,
      {
        items: rawAsc,
        getId: (r) => r.id,
        priorityIds: newestFirstIds,
        initialCount: 8,
        initialBudgetMs: 24,
        flushEvery: 3,
        flushIntervalMs: 55,
        isInstant: (r) =>
          !r.iv || !key || peekCachedDecryptedText(key, r.content, r.iv) !== undefined,
        makePlaceholder: (r) => ({
          id: r.id,
          role: r.role as "user" | "assistant",
          content: "",
          createdAt: r.created_at,
          decrypting: Boolean(r.iv && key),
        }),
        decryptItem: async (r) => {
          let content = r.content;
          if (r.iv) {
            if (!key) return null;
            try {
              content = await decryptText(key, r.content, r.iv);
            } catch {
              return null;
            }
          } else if (key) {
            const enc = await encryptText(key, r.content);
            void supabase
              .from("chat_messages")
              .update({ content: enc.ct, iv: enc.iv })
              .eq("id", r.id)
              .eq("user_id", user.id);
          }
          if (r.role === "assistant" && isCorruptedWarmupMessage(content)) {
            void supabase.from("chat_messages").delete().eq("id", r.id).eq("user_id", user.id);
            return null;
          }
          return {
            id: r.id,
            role: r.role as "user" | "assistant",
            content,
            createdAt: r.created_at,
            decrypting: false,
          };
        },
        onBatch: (batch) => {
          setMessages((prev) =>
            mergeProgressiveBatch(prev as (Msg & { id: string })[], batch, (item) =>
              Boolean(item.decrypting),
            ),
          );
        },
      },
    );

    return handle.initialItems;
  }, [sessionId, user.id, key]);

  // Load prior messages for this session
  useEffect(() => {
    let cancelled = false;
    setHydrating(true);
    setMessages([]);
    (async () => {
      const decoded = await fetchSessionMessages();
      if (cancelled) return;
      if (decoded === null) {
        toast.error("Could not load this conversation");
      } else {
        setMessages(decoded);
      }
      setHydrating(false);
      setTimeout(() => {
        focusCompanionInputIfHardwareKeyboard();
      }, 0);
    })();
    return () => {
      cancelled = true;
      cancelProgressiveScope(`chat-messages:${sessionId}`);
    };
  }, [fetchSessionMessages, focusCompanionInputIfHardwareKeyboard, sessionId]);

  // Re-sync messages when background revalidation or cross-device sync updates chat_messages
  useEffect(() => {
    let active = true;
    const handleRemoteMessagesUpdate = () => {
      if (loadingRef.current) return;
      void fetchSessionMessages().then((fresh) => {
        if (active && fresh) {
          setMessages((prev) => {
            if (JSON.stringify(prev) === JSON.stringify(fresh)) return prev;
            if (fresh.length > prev.length && fresh.at(-1)?.role === "assistant") {
              startMiddleAlignScroll();
            }
            return fresh;
          });
        }
      });
    };
    window.addEventListener(CHAT_MESSAGES_UPDATED, handleRemoteMessagesUpdate);
    return () => {
      active = false;
      window.removeEventListener(CHAT_MESSAGES_UPDATED, handleRemoteMessagesUpdate);
    };
  }, [fetchSessionMessages, startMiddleAlignScroll]);

  const send = async (rawQuestion: string) => {
    const question = rawQuestion.trim();
    if (!question || loading) return;
    clearDraft();
    const keepFocused = shouldKeepCompanionInputFocused();
    if (inputRef.current) {
      inputRef.current.value = "";
      if (keepFocused) {
        inputRef.current.focus({ preventScroll: true });
      } else {
        inputRef.current.blur();
      }
    }
    const sentSnap = getBrowserNow();
    const priorHistory = messages.filter((m) => !isCorruptedWarmupMessage(m.content));
    const userMsg: Msg = { role: "user", content: question, createdAt: sentSnap.iso };
    loadingRef.current = true;
    pendingMiddleAlignRef.current = true;
    setMessages((m) => [...m, userMsg]);
    setLoading(true);
    startMiddleAlignScroll();
    try {
      if (!key) throw new Error("Unlock your vault to continue");
      // Persist parent session first (guarantees FK exists on server) and then insert user message
      const persistUserMsgPromise = (async () => {
        const encQ = await encryptText(key, question);
        if (priorHistory.length === 0) {
          const encT = await encryptText(key, question.slice(0, 60));
          await supabase.from("chat_sessions").upsert({
            id: sessionId,
            user_id: user.id,
            title: encT.ct,
            title_iv: encT.iv,
            last_message_at: sentSnap.iso,
          });
        } else {
          await supabase
            .from("chat_sessions")
            .update({ last_message_at: sentSnap.iso })
            .eq("id", sessionId)
            .eq("user_id", user.id);
        }
        const { error: userMessageError } = await supabase.from("chat_messages").insert({
          session_id: sessionId,
          user_id: user.id,
          role: "user",
          content: encQ.ct,
          iv: encQ.iv,
          created_at: sentSnap.iso,
        });
        if (userMessageError) throw userMessageError;
        if (priorHistory.length === 0) {
          window.dispatchEvent(new Event(CHAT_SESSIONS_UPDATED));
        }
      })();

      const recentUserTurnsText = priorHistory
        .filter((m) => m.role === "user")
        .slice(-2)
        .map((m) => m.content)
        .join(" ");

      const [context] = await Promise.all([
        buildContext(user.id, key, startDate, endDate, question, recentUserTurnsText),
        persistUserMsgPromise,
      ]);
      const emailPrefix = user.email?.split("@")[0]?.toLowerCase() ?? "";
      const rawName =
        profileDisplayName ||
        (user.user_metadata?.display_name as string | undefined) ||
        (user.user_metadata?.full_name as string | undefined) ||
        (user.user_metadata?.name as string | undefined) ||
        "";
      const name =
        rawName.trim() && rawName.trim().toLowerCase() !== emailPrefix
          ? rawName.trim()
          : "the writer";

      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (!accessToken) throw new Error("Please sign in again to continue");

      // Keep only the last 4 messages (2 immediate exchanges) verbatim and digest all earlier turns
      // to minimize Groq API Free Plan token usage (TPM/TPD) while preserving conversational flow.
      const MAX_RECENT_HISTORY = 4;
      const recentHistory =
        priorHistory.length > MAX_RECENT_HISTORY
          ? priorHistory.slice(-MAX_RECENT_HISTORY)
          : priorHistory;

      let finalContext = context;
      if (priorHistory.length > MAX_RECENT_HISTORY) {
        const olderMessages = priorHistory.slice(0, -MAX_RECENT_HISTORY);
        const olderDigestLines = olderMessages.slice(-56).map((m) => {
          const speaker = m.role === "user" ? name : "Companion";
          const snippet = m.content.replace(/\s+/g, " ").trim().slice(0, 140);
          return `- ${speaker}: ${snippet}${m.content.length > 140 ? "…" : ""}`;
        });
        const olderSummaryBlock = `=== DIGEST OF EARLIER CONVERSATION (${olderMessages.length} earlier messages) ===\n${olderDigestLines.join("\n")}`;
        finalContext = `${olderSummaryBlock}\n\n${context}`.slice(0, 90_000);
      }

      const { response, transportKey, envelope } = await postEncryptedCompanionRequest(
        "/api/companion-stream",
        accessToken,
        {
          question: question.slice(0, 4000),
          sentAt: sentSnap.localDateTime,
          browserTime: sentSnap.localDateTime,
          context: finalContext,
          name,
          history: recentHistory.map((m) => ({
            role: m.role,
            content: m.content.slice(0, 1200),
            sentAt: m.createdAt ? formatBrowserFullDateTime(m.createdAt) : undefined,
          })),
        },
      );
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!response.ok) {
        const message = await response.text();
        if (contentType.includes("text/html") || isCorruptedWarmupMessage(message)) {
          throw new Error(
            "The server is warming up — please try sending your message again in a moment.",
          );
        }
        throw new Error(message || "Could not reach the companion");
      }
      if (contentType.includes("text/html")) {
        throw new Error(
          "The server is warming up — please try sending your message again in a moment.",
        );
      }

      const isEncryptedStream = response.headers.get("x-companion-encrypted") === "1";
      const reader = response.body?.getReader();
      if (!reader) throw new Error("The Companion returned an empty response");

      const decoder = new TextDecoder();
      let answer = "";
      let frameBuffer = "";
      let expectedSeq = 0;
      const streamStartSnap = getBrowserNow();
      setMessages((current) => [
        ...current,
        { role: "assistant", content: "", createdAt: streamStartSnap.iso },
      ]);

      const processEncryptedLines = async (lines: string[]) => {
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          const chunk = await decryptStreamChunk(transportKey, envelope.ts, expectedSeq, line);
          expectedSeq++;
          answer += chunk;
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const decodedPart = decoder.decode(value, { stream: true });
        if (isEncryptedStream) {
          frameBuffer += decodedPart;
          const lines = frameBuffer.split("\n");
          frameBuffer = lines.pop() ?? "";
          if (lines.length > 0) {
            await processEncryptedLines(lines);
          }
        } else {
          answer += decodedPart;
        }
        if (isCorruptedWarmupMessage(answer)) {
          void reader.cancel();
          throw new Error(
            "The server is warming up — please try sending your message again in a moment.",
          );
        }
        setMessages((current) => [
          ...current.slice(0, -1),
          { role: "assistant", content: answer, createdAt: streamStartSnap.iso },
        ]);
      }

      const tail = decoder.decode();
      if (isEncryptedStream) {
        frameBuffer += tail;
        if (frameBuffer.trim()) {
          await processEncryptedLines(frameBuffer.split("\n"));
        }
      } else {
        answer += tail;
      }

      if (!answer.trim() || isCorruptedWarmupMessage(answer)) {
        throw new Error("The Companion returned an empty response");
      }

      const replySnap = getBrowserNow();
      setMessages((current) => [
        ...current.slice(0, -1),
        { role: "assistant", content: answer, createdAt: replySnap.iso },
      ]);

      const encA = await encryptText(key, answer);
      await supabase.from("chat_messages").insert({
        session_id: sessionId,
        user_id: user.id,
        role: "assistant",
        content: encA.ct,
        iv: encA.iv,
        created_at: replySnap.iso,
      });

      // If this is the first exchange, title the session from the question
      const patch: { last_message_at: string; title?: string; title_iv?: string } = {
        last_message_at: replySnap.iso,
      };
      if (priorHistory.length === 0) {
        const encT = await encryptText(key, question.slice(0, 60));
        patch.title = encT.ct;
        patch.title_iv = encT.iv;
      }
      await supabase.from("chat_sessions").update(patch).eq("id", sessionId).eq("user_id", user.id);
      window.dispatchEvent(new Event(CHAT_SESSIONS_UPDATED));
    } catch (e: unknown) {
      setMessages((current) => {
        const last = current.at(-1);
        return last?.role === "assistant" && !priorHistory.includes(last)
          ? current.slice(0, -1)
          : current;
      });
      toast.error(e instanceof Error ? e.message : "Could not reach the companion");
    } finally {
      setLoading(false);
      setTimeout(() => {
        focusCompanionInputIfHardwareKeyboard();
      }, 0);
    }
  };

  const resetToDefault = () => {
    setStartDate(isoDay(monthAgo));
    setEndDate(isoDay(today));
    setTimeout(() => {
      focusCompanionInputIfHardwareKeyboard();
    }, 0);
  };

  return (
    <div className="space-y-4">
      <div className="paper-card p-4 grid gap-3 sm:grid-cols-3">
        <label className="text-sm">
          <span className="mb-1 block text-xs uppercase tracking-wide text-muted-foreground">
            Diary From
          </span>
          <input
            type="date"
            value={startDate}
            max={endDate}
            onChange={(e) => setStartDate(e.target.value)}
            className="w-full rounded-md border border-input bg-card px-2 py-1.5"
          />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-xs uppercase tracking-wide text-muted-foreground">
            To
          </span>
          <input
            type="date"
            value={endDate}
            min={startDate}
            onChange={(e) => setEndDate(e.target.value)}
            className="w-full rounded-md border border-input bg-card px-2 py-1.5"
          />
        </label>
        <div className="flex items-end">
          <button
            onClick={resetToDefault}
            className="w-full rounded-md border border-border bg-secondary/50 px-3 py-1.5 text-sm hover:bg-secondary"
          >
            Last 30 days
          </button>
        </div>
      </div>

      {!hydrating && messages.length === 0 && (
        <div className="paper-card p-6">
          <p className="text-sm text-muted-foreground mb-3">Try asking:</p>
          <div className="flex flex-wrap gap-2">
            {PROMPTS.map((p) => (
              <button
                key={p}
                onClick={() => send(p)}
                className="rounded-full border border-border bg-secondary/60 px-3 py-1.5 text-sm text-secondary-foreground hover:bg-secondary"
              >
                {p}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="space-y-3">
        {hydrating && <p className="font-hand text-sepia">loading conversation...</p>}
        {messages.map((m, i) => {
          const prevCreatedAt = i > 0 ? messages[i - 1]?.createdAt : null;
          const gapSeparator = getChatGapSeparatorLabel(prevCreatedAt, m.createdAt);
          return (
            <div key={i} className="space-y-3">
              {gapSeparator && (
                <div className="my-4 flex items-center gap-3">
                  <div className="h-px flex-1 bg-border/70" />
                  <span className="shrink-0 text-[11px] font-medium tracking-wide text-muted-foreground">
                    {gapSeparator}
                  </span>
                  <div className="h-px flex-1 bg-border/70" />
                </div>
              )}
              <div className={m.role === "user" ? "flex justify-end" : ""}>
                {m.role === "user" ? (
                  <div className="max-w-[80%] rounded-2xl bg-primary px-4 py-2.5 text-primary-foreground">
                    {m.decrypting ? (
                      <div className="h-4 w-36 animate-pulse rounded bg-primary-foreground/25" />
                    ) : (
                      <Markdown>{m.content}</Markdown>
                    )}
                  </div>
                ) : (
                  <div
                    ref={i === messages.length - 1 ? latestAssistantRef : undefined}
                    className="paper-card max-w-[90%] p-4"
                  >
                    <p className="mb-2 font-hand text-lg leading-none text-sepia">companion</p>
                    {m.decrypting ? (
                      <div className="space-y-2 py-1">
                        <div className="h-3.5 w-60 animate-pulse rounded bg-secondary/65" />
                        <div className="h-3.5 w-44 animate-pulse rounded bg-secondary/50" />
                      </div>
                    ) : (
                      <Markdown>{m.content}</Markdown>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        {loading && messages.at(-1)?.role !== "assistant" && (
          <p ref={incomingReplySlotRef} className="font-hand text-sepia">
            thinking...
          </p>
        )}
      </div>

      <div ref={bottomRef} className="m-0 h-0 [overflow-anchor:none]" aria-hidden />
      <form
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault();
          send(input);
        }}
        className="glass-card fixed bottom-4 left-4 right-4 z-30 mx-auto flex max-w-3xl items-center gap-2 p-2"
      >
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Ask about your story..."
          className="flex-1 bg-transparent px-3 py-2 outline-none placeholder:text-muted-foreground/60"
        />
        <button
          type="submit"
          disabled={loading || !input.trim()}
          className="flex items-center gap-1 rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50"
        >
          <Send className="size-4" /> Send
        </button>
      </form>
    </div>
  );
}

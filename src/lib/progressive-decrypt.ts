/**
 * Progressive serial decryption engine (most-recent-first).
 *
 * Instead of running bulk `Promise.all` decryption across every encrypted record
 * (which saturates the main thread with ML-KEM-1024 decapsulations and freezes
 * startup in both online and offline modes), this module:
 *  1. Orders records most-recent-first (with optional priority IDs at the front).
 *  2. Decrypts already-cached items and the newest immediate slice right away.
 *  3. Decrypts older records strictly serially (one at a time), yielding to the
 *     browser event loop between items so scrolling, typing, and clicks stay smooth.
 *  4. Supports on-demand priority bumping if the user opens an older item early.
 *  5. Cancels all active text and media decryption jobs immediately when the
 *     vault locks (`papervault:vault-locked`) or a newer fetch replaces the scope.
 */

const VAULT_LOCKED_EVENT_NAME = "papervault:vault-locked";

export function parseSortableTimestamp(value: string | number | null | undefined): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function sortMostRecentFirst<T>(
  items: readonly T[],
  getTimestamp: (item: T) => string | number | null | undefined,
): T[] {
  return items
    .map((item, idx) => ({ item, idx, ts: parseSortableTimestamp(getTimestamp(item)) }))
    .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : a.idx - b.idx))
    .map((entry) => entry.item);
}

export function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

export interface SerialDecryptOptions<TRaw, TOut> {
  items: readonly TRaw[];
  getId: (raw: TRaw) => string;
  decryptItem: (raw: TRaw) => Promise<TOut | null>;
  makePlaceholder: (raw: TRaw) => TOut;
  /** Return true if decrypting this item is already instant (plaintext or in-memory cache hit). */
  isInstant?: (raw: TRaw) => boolean;
  /** Optional IDs to place at the very front of the decryption order. */
  priorityIds?: readonly string[];
  /** Number of newest uncached items to decrypt immediately before returning initial list. */
  initialCount?: number;
  /** Max time budget (ms) for the immediate initial slice (at least 1 uncached item is allowed). */
  initialBudgetMs?: number;
  /** Flush batched updates every N decrypted items. */
  flushEvery?: number;
  /** Or flush whenever this many milliseconds have elapsed since last flush. */
  flushIntervalMs?: number;
  /** Called progressively as older items finish decrypting serially. */
  onBatch: (updates: Map<string, TOut | null>) => void;
  /** Optional abort signal to stop serial background decryption immediately. */
  signal?: AbortSignal;
  /** Custom yield function (injectable for deterministic unit tests). */
  yieldFn?: () => Promise<void>;
}

export interface SerialDecryptHandle<TOut> {
  initialItems: TOut[];
  pendingCount: number;
  done: Promise<void>;
  prioritize: (id: string) => void;
  cancel: () => void;
}

export async function runSerialDecryption<TRaw, TOut>(
  options: SerialDecryptOptions<TRaw, TOut>,
): Promise<SerialDecryptHandle<TOut>> {
  const {
    items,
    getId,
    decryptItem,
    makePlaceholder,
    isInstant,
    priorityIds,
    initialCount = 4,
    initialBudgetMs = 24,
    flushEvery = 2,
    flushIntervalMs = 50,
    onBatch,
    signal,
    yieldFn = yieldToMainThread,
  } = options;

  const controller = new AbortController();
  const isAborted = () => controller.signal.aborted || Boolean(signal?.aborted);
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  // Keep display order matching `items`, but order work queue strictly by `priorityIds` sequence first
  const workOrder: TRaw[] = [];
  if (priorityIds && priorityIds.length > 0) {
    const byId = new Map<string, TRaw>();
    for (const raw of items) {
      byId.set(getId(raw), raw);
    }
    const added = new Set<string>();
    for (const pid of priorityIds) {
      const hit = byId.get(pid);
      if (hit && !added.has(pid)) {
        workOrder.push(hit);
        added.add(pid);
      }
    }
    for (const raw of items) {
      const id = getId(raw);
      if (!added.has(id)) {
        workOrder.push(raw);
      }
    }
  } else {
    workOrder.push(...items);
  }

  const resolvedById = new Map<string, TOut | null>();
  const remainingQueue: TRaw[] = [];
  const startNow = typeof performance !== "undefined" ? performance.now() : Date.now();
  let uncachedDone = 0;

  // Phase 1: Immediately resolve instant/cached items + newest initial slice
  for (const raw of workOrder) {
    if (isAborted()) break;
    const id = getId(raw);
    const instant = isInstant ? isInstant(raw) : false;
    const elapsed =
      (typeof performance !== "undefined" ? performance.now() : Date.now()) - startNow;
    const withinBudget =
      uncachedDone === 0 || (uncachedDone < initialCount && elapsed < initialBudgetMs);

    if (instant || (initialCount > 0 && withinBudget)) {
      try {
        const decrypted = await decryptItem(raw);
        resolvedById.set(id, decrypted);
      } catch {
        resolvedById.set(id, null);
      }
      if (!instant) {
        uncachedDone += 1;
      }
    } else {
      remainingQueue.push(raw);
    }
  }

  // Build initial list in original display order (decrypted items + placeholders for older rows)
  const initialItems: TOut[] = [];
  for (const raw of items) {
    const id = getId(raw);
    if (resolvedById.has(id)) {
      const value = resolvedById.get(id);
      if (value !== null && value !== undefined) {
        initialItems.push(value);
      }
    } else {
      initialItems.push(makePlaceholder(raw));
    }
  }

  const prioritize = (targetId: string) => {
    const idx = remainingQueue.findIndex((item) => getId(item) === targetId);
    if (idx > 0) {
      const [picked] = remainingQueue.splice(idx, 1);
      remainingQueue.unshift(picked);
    }
  };

  const cancel = () => {
    controller.abort();
    remainingQueue.length = 0;
  };

  const pendingCount = remainingQueue.length;

  // Phase 2: Serial background decryption (strictly 1 item at a time, yielding between items)
  const done = (async () => {
    if (remainingQueue.length === 0 || isAborted()) {
      signal?.removeEventListener("abort", onExternalAbort);
      return;
    }

    let pendingFlush = new Map<string, TOut | null>();
    let lastFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();

    const flush = () => {
      if (pendingFlush.size === 0 || isAborted()) return;
      const batch = pendingFlush;
      pendingFlush = new Map<string, TOut | null>();
      lastFlushAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      onBatch(batch);
    };

    try {
      while (remainingQueue.length > 0 && !isAborted()) {
        await yieldFn();
        if (isAborted()) break;

        const next = remainingQueue.shift();
        if (!next) break;

        const id = getId(next);
        let decoded: TOut | null = null;
        try {
          decoded = await decryptItem(next);
        } catch {
          decoded = null;
        }
        if (isAborted()) break;

        pendingFlush.set(id, decoded);

        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (
          pendingFlush.size >= flushEvery ||
          now - lastFlushAt >= flushIntervalMs ||
          remainingQueue.length === 0
        ) {
          flush();
        }
      }
      flush();
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
    }
  })();

  return {
    initialItems,
    pendingCount,
    done,
    prioritize,
    cancel,
  };
}

// ---------------------------------------------------------------------------
// Scoped Registry for Query-level Progressive Decryption + Vault Lock Cleanup
// ---------------------------------------------------------------------------

interface ActiveScopeEntry {
  cancel: () => void;
  prioritize: (id: string) => void;
}

const activeScopes = new Map<string, ActiveScopeEntry>();

export function cancelProgressiveScope(scopeKey: string): void {
  const existing = activeScopes.get(scopeKey);
  if (existing) {
    existing.cancel();
    activeScopes.delete(scopeKey);
  }
}

export function prioritizeProgressiveItem(scopeKey: string, id: string): void {
  activeScopes.get(scopeKey)?.prioritize(id);
}

export function cancelAllProgressiveDecryption(): void {
  for (const entry of activeScopes.values()) {
    entry.cancel();
  }
  activeScopes.clear();
  cancelAllSerialMediaTasks();
}

export async function runScopedSerialDecryption<TRaw, TOut>(
  scopeKey: string,
  options: Omit<SerialDecryptOptions<TRaw, TOut>, "signal">,
): Promise<SerialDecryptHandle<TOut>> {
  cancelProgressiveScope(scopeKey);
  const scopeController = new AbortController();

  const handle = await runSerialDecryption<TRaw, TOut>({
    ...options,
    signal: scopeController.signal,
  });

  const entry: ActiveScopeEntry = {
    cancel: () => {
      scopeController.abort();
      handle.cancel();
    },
    prioritize: handle.prioritize,
  };

  if (handle.pendingCount > 0 && !scopeController.signal.aborted) {
    activeScopes.set(scopeKey, entry);
    void handle.done.finally(() => {
      if (activeScopes.get(scopeKey) === entry) {
        activeScopes.delete(scopeKey);
      }
    });
  }

  return handle;
}

/**
 * Helper to immutably patch a cached array of items with a progressive decryption batch
 * while preserving any concurrent user edits/inserts/deletes.
 */
export function mergeProgressiveBatch<T extends { id: string }>(
  previous: readonly T[] | undefined,
  batch: ReadonlyMap<string, T | null>,
  isStillPlaceholder?: (item: T) => boolean,
): T[] {
  if (!previous || previous.length === 0) return [];
  const next: T[] = [];
  for (const item of previous) {
    if (!batch.has(item.id)) {
      next.push(item);
      continue;
    }
    // If the user already edited this item locally so it's no longer a placeholder, keep user's version
    if (isStillPlaceholder && !isStillPlaceholder(item)) {
      next.push(item);
      continue;
    }
    const replacement = batch.get(item.id);
    if (replacement !== null && replacement !== undefined) {
      next.push(replacement);
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// Serial Priority Queue for Encrypted Media Blobs (Gallery photos, etc.)
// ---------------------------------------------------------------------------

interface QueuedMediaTask {
  priority: number;
  seq: number;
  signal?: AbortSignal;
  run: () => Promise<void>;
  resolve: () => void;
}

const mediaQueue: QueuedMediaTask[] = [];
let mediaQueueRunning = false;
let mediaSeqCounter = 0;

function cancelAllSerialMediaTasks(): void {
  const drained = mediaQueue.splice(0, mediaQueue.length);
  for (const task of drained) {
    task.resolve();
  }
}

async function drainMediaQueue(): Promise<void> {
  if (mediaQueueRunning) return;
  mediaQueueRunning = true;
  try {
    while (mediaQueue.length > 0) {
      // Pick highest priority (most recent / visible); tie-break by FIFO seq
      let bestIdx = 0;
      for (let i = 1; i < mediaQueue.length; i++) {
        const a = mediaQueue[i];
        const b = mediaQueue[bestIdx];
        if (a.priority > b.priority || (a.priority === b.priority && a.seq < b.seq)) {
          bestIdx = i;
        }
      }
      const [task] = mediaQueue.splice(bestIdx, 1);
      if (!task) continue;
      if (!task.signal?.aborted) {
        try {
          await task.run();
        } catch {
          // caller handles its own error state
        }
      }
      task.resolve();
      if (mediaQueue.length > 0) {
        await yieldToMainThread();
      }
    }
  } finally {
    mediaQueueRunning = false;
  }
}

/**
 * Enqueue a heavy media blob decryption task so photos decrypt strictly serially
 * (highest priority / newest / visible first) instead of freezing the UI with
 * dozens of parallel ML-KEM-1024 + AES-GCM image decryptions.
 */
export function enqueueSerialMediaTask(
  run: () => Promise<void>,
  options?: { priority?: number; signal?: AbortSignal },
): Promise<void> {
  if (options?.signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const task: QueuedMediaTask = {
      priority: options?.priority ?? 0,
      seq: ++mediaSeqCounter,
      signal: options?.signal,
      run,
      resolve,
    };
    if (options?.signal) {
      options.signal.addEventListener(
        "abort",
        () => {
          const idx = mediaQueue.indexOf(task);
          if (idx !== -1) {
            mediaQueue.splice(idx, 1);
            task.resolve();
          }
        },
        { once: true },
      );
    }
    mediaQueue.push(task);
    void drainMediaQueue();
  });
}

// Immediately abort all pending progressive decryption jobs when the vault locks
if (typeof window !== "undefined") {
  window.addEventListener(VAULT_LOCKED_EVENT_NAME, () => {
    cancelAllProgressiveDecryption();
  });
}

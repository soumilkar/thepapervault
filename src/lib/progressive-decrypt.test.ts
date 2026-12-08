import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  enqueueSerialMediaTask,
  mergeProgressiveBatch,
  runSerialDecryption,
  sortMostRecentFirst,
} from "./progressive-decrypt";

describe("progressive-decrypt", () => {
  it("sorts items strictly most-recent-first while preserving tie order", () => {
    const raw = [
      { id: "old", date: "2024-01-10T10:00:00Z" },
      { id: "newest", date: "2026-12-08T12:00:00Z" },
      { id: "mid-a", date: "2025-06-01T00:00:00Z" },
      { id: "mid-b", date: "2025-06-01T00:00:00Z" },
      { id: "missing", date: null },
    ];
    const sorted = sortMostRecentFirst(raw, (r) => r.date);
    assert.deepEqual(
      sorted.map((r) => r.id),
      ["newest", "mid-a", "mid-b", "old", "missing"],
    );
  });

  it("decrypts newest items immediately and older items strictly serially (max concurrency 1)", async () => {
    const items = [
      { id: "1", label: "newest" },
      { id: "2", label: "second" },
      { id: "3", label: "third" },
      { id: "4", label: "fourth" },
      { id: "5", label: "oldest" },
    ];

    let inFlight = 0;
    let maxConcurrency = 0;
    const decryptedOrder: string[] = [];
    const batches: string[][] = [];

    const handle = await runSerialDecryption({
      items,
      getId: (i) => i.id,
      initialCount: 2,
      initialBudgetMs: 1000,
      flushEvery: 1,
      flushIntervalMs: 0,
      yieldFn: () => Promise.resolve(),
      makePlaceholder: (i) => ({ id: i.id, text: "", decrypting: true }),
      decryptItem: async (i) => {
        inFlight += 1;
        maxConcurrency = Math.max(maxConcurrency, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        decryptedOrder.push(i.id);
        inFlight -= 1;
        return { id: i.id, text: `plain:${i.label}`, decrypting: false };
      },
      onBatch: (batch) => {
        batches.push(Array.from(batch.keys()));
      },
    });

    // Immediate slice has first 2 decrypted and last 3 as placeholders
    assert.equal(handle.initialItems.length, 5);
    assert.equal(handle.initialItems[0].decrypting, false);
    assert.equal(handle.initialItems[1].decrypting, false);
    assert.equal(handle.initialItems[2].decrypting, true);
    assert.equal(handle.initialItems[3].decrypting, true);
    assert.equal(handle.initialItems[4].decrypting, true);
    assert.equal(handle.pendingCount, 3);

    await handle.done;

    assert.equal(maxConcurrency, 1, "decryption must run strictly serially");
    assert.deepEqual(decryptedOrder, ["1", "2", "3", "4", "5"]);
    assert.deepEqual(batches, [["3"], ["4"], ["5"]]);
  });

  it("supports on-demand priority promotion for an older item", async () => {
    const items = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    const order: string[] = [];

    const handle = await runSerialDecryption({
      items,
      getId: (i) => i.id,
      initialCount: 1,
      initialBudgetMs: 1000,
      flushEvery: 1,
      yieldFn: () => new Promise((r) => setTimeout(r, 5)),
      makePlaceholder: (i) => ({ id: i.id, decrypting: true }),
      decryptItem: async (i) => {
        order.push(i.id);
        return { id: i.id, decrypting: false };
      },
      onBatch: () => {},
    });

    // Immediately bump oldest item "d" ahead of "b" and "c"
    handle.prioritize("d");
    await handle.done;

    assert.deepEqual(order, ["a", "d", "b", "c"]);
  });

  it("decrypts in exact priorityIds order while keeping chronological display order", async () => {
    const chronological = [{ id: "m1" }, { id: "m2" }, { id: "m3" }, { id: "m4" }];
    const decryptOrder: string[] = [];

    const handle = await runSerialDecryption({
      items: chronological,
      getId: (m) => m.id,
      priorityIds: ["m4", "m3", "m2", "m1"],
      initialCount: 2,
      initialBudgetMs: 1000,
      flushEvery: 1,
      yieldFn: () => Promise.resolve(),
      makePlaceholder: (m) => ({ id: m.id, decrypting: true }),
      decryptItem: async (m) => {
        decryptOrder.push(m.id);
        return { id: m.id, decrypting: false };
      },
      onBatch: () => {},
    });

    // Display order remains chronological, with newest 2 decrypted immediately
    assert.deepEqual(
      handle.initialItems.map((m) => [m.id, m.decrypting]),
      [
        ["m1", true],
        ["m2", true],
        ["m3", false],
        ["m4", false],
      ],
    );
    await handle.done;
    assert.deepEqual(decryptOrder, ["m4", "m3", "m2", "m1"]);
  });

  it("stops immediately and emits no further batches when aborted (vault lock)", async () => {
    const controller = new AbortController();
    const items = [{ id: "1" }, { id: "2" }, { id: "3" }, { id: "4" }];
    const processed: string[] = [];
    let batchCallbacksAfterAbort = 0;

    const handle = await runSerialDecryption({
      items,
      getId: (i) => i.id,
      initialCount: 1,
      initialBudgetMs: 1000,
      flushEvery: 1,
      signal: controller.signal,
      yieldFn: () => new Promise((r) => setTimeout(r, 5)),
      makePlaceholder: (i) => ({ id: i.id, decrypting: true }),
      decryptItem: async (i) => {
        processed.push(i.id);
        if (i.id === "2") {
          controller.abort();
        }
        return { id: i.id, decrypting: false };
      },
      onBatch: () => {
        if (controller.signal.aborted) {
          batchCallbacksAfterAbort += 1;
        }
      },
    });

    await handle.done;
    assert.deepEqual(processed, ["1", "2"]);
    assert.equal(batchCallbacksAfterAbort, 0);
  });

  it("preserves user-edited entries when merging progressive batches", () => {
    const prev = [
      { id: "1", title: "Edited by user", decrypting: false },
      { id: "2", title: "", decrypting: true },
      { id: "3", title: "", decrypting: true },
    ];
    const batch = new Map<string, { id: string; title: string; decrypting: boolean } | null>([
      ["1", { id: "1", title: "Stale from decrypt", decrypting: false }],
      ["2", { id: "2", title: "Decrypted 2", decrypting: false }],
      ["3", null],
    ]);

    const merged = mergeProgressiveBatch(prev, batch, (item) => item.decrypting);
    assert.deepEqual(merged, [
      { id: "1", title: "Edited by user", decrypting: false },
      { id: "2", title: "Decrypted 2", decrypting: false },
    ]);
  });

  it("runs media decryption tasks strictly serially with highest priority first", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    const makeTask = (label: string) => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(label);
      await new Promise((r) => setTimeout(r, 4));
      active -= 1;
    };

    const p1 = enqueueSerialMediaTask(makeTask("first-started"), { priority: 10 });
    const p2 = enqueueSerialMediaTask(makeTask("older-photo"), { priority: 100 });
    const p3 = enqueueSerialMediaTask(makeTask("newest-photo"), { priority: 500 });
    const p4 = enqueueSerialMediaTask(makeTask("mid-photo"), { priority: 250 });

    await Promise.all([p1, p2, p3, p4]);
    assert.equal(maxActive, 1);
    assert.deepEqual(order, ["first-started", "newest-photo", "mid-photo", "older-photo"]);
  });
});

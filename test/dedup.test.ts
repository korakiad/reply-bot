import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { createDedupStore } from "../src/store/dedup.ts";

const DB_PATH = "/tmp/reply-bot-dedup-test.sqlite";

describe("dedupStore", () => {
  beforeEach(() => {
    try {
      rmSync(DB_PATH);
    } catch {}
  });
  afterEach(() => {
    try {
      rmSync(DB_PATH);
    } catch {}
  });

  it("returns false on first sight, true after marking", () => {
    const store = createDedupStore(new Database(DB_PATH));
    expect(store.hasSeen("evt-1")).toBe(false);
    store.markSeen("evt-1");
    expect(store.hasSeen("evt-1")).toBe(true);
  });

  it("treats different ids independently", () => {
    const store = createDedupStore(new Database(DB_PATH));
    store.markSeen("evt-1");
    expect(store.hasSeen("evt-2")).toBe(false);
  });

  it("reapOlderThan removes entries older than the cutoff", () => {
    const store = createDedupStore(new Database(DB_PATH));
    const now = Date.now();
    store.markSeenAt("old", now - 10_000);
    store.markSeenAt("new", now - 100);
    store.reapOlderThan(now - 1_000);
    expect(store.hasSeen("old")).toBe(false);
    expect(store.hasSeen("new")).toBe(true);
  });
});

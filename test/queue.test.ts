import { describe, expect, it } from "bun:test";
import { createQueue } from "../src/bot/queue.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("createQueue", () => {
  it("processes all enqueued jobs", async () => {
    const results: number[] = [];
    const q = createQueue<number>({
      concurrency: 2,
      handler: async (n) => {
        await sleep(10);
        results.push(n);
      },
    });
    q.enqueue(1);
    q.enqueue(2);
    q.enqueue(3);
    await q.drain();
    expect(results.sort()).toEqual([1, 2, 3]);
  });

  it("respects the concurrency cap", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const q = createQueue<number>({
      concurrency: 3,
      handler: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(20);
        inFlight--;
      },
    });
    for (let i = 0; i < 10; i++) q.enqueue(i);
    await q.drain();
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThan(0);
  });

  it("survives a handler error and keeps draining", async () => {
    const results: number[] = [];
    const q = createQueue<number>({
      concurrency: 1,
      handler: async (n) => {
        if (n === 2) throw new Error("boom");
        results.push(n);
      },
    });
    q.enqueue(1);
    q.enqueue(2);
    q.enqueue(3);
    await q.drain();
    expect(results).toEqual([1, 3]);
  });
});

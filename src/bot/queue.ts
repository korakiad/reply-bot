export interface Queue<T> {
  enqueue(item: T): void;
  drain(): Promise<void>;
  depth(): number;
}

export interface QueueOptions<T> {
  concurrency: number;
  handler: (item: T) => Promise<void>;
  onError?: (err: unknown, item: T) => void;
}

export function createQueue<T>(opts: QueueOptions<T>): Queue<T> {
  const items: T[] = [];
  const inFlight = new Set<Promise<void>>();

  function spawn(item: T): void {
    const p = (async () => {
      try {
        await opts.handler(item);
      } catch (err) {
        opts.onError?.(err, item);
      }
    })();
    inFlight.add(p);
    p.finally(() => {
      inFlight.delete(p);
      tick();
    });
  }

  function tick(): void {
    while (inFlight.size < opts.concurrency && items.length > 0) {
      const next = items.shift()!;
      spawn(next);
    }
  }

  return {
    enqueue(item) {
      items.push(item);
      tick();
    },
    async drain() {
      while (items.length > 0 || inFlight.size > 0) {
        await Promise.all([...inFlight]);
      }
    },
    depth() {
      return items.length + inFlight.size;
    },
  };
}

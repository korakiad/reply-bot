import type { Database } from "bun:sqlite";

export interface DedupStore {
  hasSeen(id: string): boolean;
  markSeen(id: string): void;
  markSeenAt(id: string, seenAtMs: number): void;
  reapOlderThan(cutoffMs: number): void;
}

export function createDedupStore(db: Database): DedupStore {
  db.run(`
    CREATE TABLE IF NOT EXISTS seen (
      id TEXT PRIMARY KEY,
      seen_at INTEGER NOT NULL
    )
  `);

  const hasStmt = db.query<{ id: string }, [string]>("SELECT id FROM seen WHERE id = ?");
  const insertStmt = db.query<unknown, [string, number]>(
    "INSERT OR REPLACE INTO seen (id, seen_at) VALUES (?, ?)"
  );
  const reapStmt = db.query<unknown, [number]>("DELETE FROM seen WHERE seen_at < ?");

  return {
    hasSeen(id) {
      return hasStmt.get(id) !== null;
    },
    markSeen(id) {
      insertStmt.run(id, Date.now());
    },
    markSeenAt(id, seenAtMs) {
      insertStmt.run(id, seenAtMs);
    },
    reapOlderThan(cutoffMs) {
      reapStmt.run(cutoffMs);
    },
  };
}

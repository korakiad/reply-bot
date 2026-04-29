# GitLab Reply Bot Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Build a self-hosted GitLab issue-reply bot in Elysia/Bun that uses `@github/copilot-sdk` for LLM responses and an Obsidian markdown vault as a domain knowledge base. The LLM decides per-issue whether to consult the vault via a `search_wiki` tool.

**Architecture:** Single Elysia process. `POST /gitlab/webhook` verifies the GitLab shared secret, filters relevant events (new issue, or comment that mentions the bot), deduplicates against a `bun:sqlite` table, acks `200 OK`, and enqueues a job. An in-process worker pool (concurrency cap 5) runs each job through a `copilot-sdk` session with a `searchWiki` tool registered, then posts the comment back to GitLab via REST.

**Tech Stack:** Bun ≥ 1.1, Elysia, `@github/copilot-sdk`, `flexsearch` (lexical search over the vault), `gray-matter` (markdown frontmatter), `chokidar` (vault file watcher), `pino` (logger), `zod` (env validation), `bun:sqlite` (built-in dedup store), Bun's built-in test runner.

**Reference design:** See `docs/plans/2026-04-29-gitlab-reply-bot-design.md` for full architecture, decisions, and the rationale behind every choice in this plan. Re-read it if any task feels ambiguous.

---

## Prerequisites (do these BEFORE Task 1)

These are one-time, manual setup steps. The plan assumes they're done.

1. **Install Bun** if not already present. Verify: `bun --version` returns ≥ 1.1.
2. **Install GitHub Copilot CLI** and authenticate it. Verify: `copilot --version` works. (See https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli)
3. The working directory is `G:\claude-project\workspace-doctor\reply-bot`. The git repo is already initialized (root commit contains the design doc).

GitLab-side setup (a dedicated bot user, PAT, and webhook config) does NOT need to be done before coding — it's only needed for the manual smoke test in Task 18.

---

## Task 1: Bootstrap the Bun + Elysia project

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `src/server.ts` (minimal Elysia hello-world)
- Create: `.env.example`
- Modify: `.gitignore` (already exists from design commit; verify entries)

**Step 1: Initialize package.json**

Run:
```bash
bun init -y
```

Then overwrite the generated `package.json` with this exact content:

```json
{
  "name": "reply-bot",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "bun run --watch src/server.ts",
    "start": "bun run src/server.ts",
    "test": "bun test",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@github/copilot-sdk": "^0.1.8",
    "chokidar": "^4.0.1",
    "elysia": "^1.1.25",
    "flexsearch": "^0.7.43",
    "gray-matter": "^4.0.3",
    "pino": "^9.5.0",
    "zod": "^4.3.6"
  },
  "devDependencies": {
    "@types/bun": "latest",
    "@types/flexsearch": "^0.7.6",
    "typescript": "^5.6.0"
  }
}
```

**Step 2: Install dependencies**

Run:
```bash
bun install
```

Expected: dependencies installed under `node_modules/`. No errors. (Warnings about peer deps are fine.)

**Step 3: Write tsconfig.json**

Create `tsconfig.json`:

```json
{
  "compilerOptions": {
    "lib": ["ESNext"],
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "moduleDetection": "force",
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "noEmit": true,
    "strict": true,
    "skipLibCheck": true,
    "noFallthroughCasesInSwitch": true,
    "forceConsistentCasingInFileNames": true,
    "types": ["bun-types"],
    "esModuleInterop": true
  },
  "include": ["src/**/*", "test/**/*"],
  "exclude": ["node_modules", "dist", "data"]
}
```

**Step 4: Write minimal Elysia hello-world**

Create `src/server.ts`:

```ts
import { Elysia } from "elysia";

const app = new Elysia()
  .get("/health", () => ({ status: "ok" }))
  .listen(Number(process.env.PORT ?? 3000));

console.log(`reply-bot listening on http://localhost:${app.server?.port}`);
```

**Step 5: Write .env.example**

Create `.env.example` with this exact content:

```env
# GitLab connection
GITLAB_BASE_URL=http://gitlab.local
GITLAB_TOKEN=glpat-replace-me
GITLAB_BOT_USERNAME=wiki-bot
GITLAB_WEBHOOK_SECRET=replace-me-with-32-bytes-random

# Vault
VAULT_PATH=/data/obsidian-vault

# LLM
COPILOT_MODEL=claude-sonnet-4.5

# Server
PORT=3000
LOG_LEVEL=info
BOT_DRY_RUN=true
MAX_CONCURRENT_SESSIONS=5
```

**Step 6: Verify .gitignore**

Open `.gitignore`. Confirm it contains: `node_modules/`, `.env`, `data/`, `*.sqlite`, `dist/`. (It was created in the design commit.)

**Step 7: Smoke test the server starts**

Run:
```bash
bun run src/server.ts
```

Expected: console prints `reply-bot listening on http://localhost:3000`. In another terminal: `curl http://localhost:3000/health` → `{"status":"ok"}`.

Stop with Ctrl+C.

**Step 8: Commit**

```bash
git add package.json bun.lockb tsconfig.json src/server.ts .env.example .gitignore
git commit -m "feat: bootstrap bun + elysia project skeleton"
```

(If `bun.lockb` is binary and you'd rather use `bun.lock`, that's fine — Bun's newer lockfile is text JSON.)

---

## Task 2: Logger module

**Files:**
- Create: `src/lib/log.ts`

**Step 1: Write the module**

Create `src/lib/log.ts`:

```ts
import pino from "pino";

export const log = pino({
  level: process.env.LOG_LEVEL ?? "info",
  formatters: {
    level: (label) => ({ level: label }),
  },
});
```

**Step 2: Smoke test**

Open a Bun REPL and verify the import works:
```bash
bun -e "import('./src/lib/log.ts').then(m => m.log.info('hello'))"
```

Expected: a JSON line with `"level":"info","msg":"hello"`.

**Step 3: Commit**

```bash
git add src/lib/log.ts
git commit -m "feat: add pino logger"
```

---

## Task 3: Config module (zod-validated env)

**Files:**
- Create: `src/config.ts`
- Create: `test/config.test.ts`

**Step 1: Write the failing test**

Create `test/config.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  it("returns parsed config when env is complete", () => {
    const cfg = loadConfig({
      GITLAB_BASE_URL: "http://gitlab.local",
      GITLAB_TOKEN: "glpat-x",
      GITLAB_BOT_USERNAME: "wiki-bot",
      GITLAB_WEBHOOK_SECRET: "s".repeat(32),
      VAULT_PATH: "/tmp/vault",
      COPILOT_MODEL: "claude-sonnet-4.5",
      PORT: "3000",
      LOG_LEVEL: "info",
      BOT_DRY_RUN: "true",
      MAX_CONCURRENT_SESSIONS: "5",
    });
    expect(cfg.PORT).toBe(3000);
    expect(cfg.BOT_DRY_RUN).toBe(true);
    expect(cfg.MAX_CONCURRENT_SESSIONS).toBe(5);
  });

  it("throws when a required var is missing", () => {
    expect(() =>
      loadConfig({
        GITLAB_BASE_URL: "http://gitlab.local",
        // GITLAB_TOKEN missing
      } as Record<string, string>)
    ).toThrow();
  });

  it("throws when GITLAB_WEBHOOK_SECRET is too short", () => {
    expect(() =>
      loadConfig({
        GITLAB_BASE_URL: "http://gitlab.local",
        GITLAB_TOKEN: "glpat-x",
        GITLAB_BOT_USERNAME: "wiki-bot",
        GITLAB_WEBHOOK_SECRET: "short",
        VAULT_PATH: "/tmp/vault",
        COPILOT_MODEL: "claude-sonnet-4.5",
      } as Record<string, string>)
    ).toThrow();
  });
});
```

**Step 2: Run test to verify it fails**

```bash
bun test test/config.test.ts
```

Expected: FAIL — `Cannot find module '../src/config.ts'`.

**Step 3: Write minimal implementation**

Create `src/config.ts`:

```ts
import { z } from "zod";

const schema = z.object({
  GITLAB_BASE_URL: z.string().url(),
  GITLAB_TOKEN: z.string().min(1),
  GITLAB_BOT_USERNAME: z.string().min(1),
  GITLAB_WEBHOOK_SECRET: z.string().min(16),
  VAULT_PATH: z.string().min(1),
  COPILOT_MODEL: z.string().default("claude-sonnet-4.5"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  BOT_DRY_RUN: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  MAX_CONCURRENT_SESSIONS: z.coerce.number().int().positive().default(5),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
```

**Step 4: Run test to verify it passes**

```bash
bun test test/config.test.ts
```

Expected: 3 pass, 0 fail.

**Step 5: Commit**

```bash
git add src/config.ts test/config.test.ts
git commit -m "feat: add zod-validated config loader"
```

---

## Task 4: Webhook signature verification

**Files:**
- Create: `src/gitlab/verify.ts`
- Create: `test/verify.test.ts`

GitLab webhook verification is just a constant-time string compare against the `X-Gitlab-Token` header. Constant-time matters: a regular `===` leaks timing info that could let an attacker brute-force the secret one byte at a time.

**Step 1: Write the failing test**

Create `test/verify.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { verifyGitlabToken } from "../src/gitlab/verify.ts";

describe("verifyGitlabToken", () => {
  it("returns true when tokens match exactly", () => {
    expect(verifyGitlabToken("supersecret", "supersecret")).toBe(true);
  });

  it("returns false when tokens differ", () => {
    expect(verifyGitlabToken("supersecret", "other")).toBe(false);
  });

  it("returns false when one is empty", () => {
    expect(verifyGitlabToken("", "supersecret")).toBe(false);
    expect(verifyGitlabToken("supersecret", "")).toBe(false);
  });

  it("returns false when received is undefined", () => {
    expect(verifyGitlabToken(undefined, "supersecret")).toBe(false);
  });
});
```

**Step 2: Run test to verify it fails**

```bash
bun test test/verify.test.ts
```

Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `src/gitlab/verify.ts`:

```ts
import { timingSafeEqual } from "node:crypto";

export function verifyGitlabToken(
  received: string | undefined,
  expected: string
): boolean {
  if (!received || !expected) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
```

**Step 4: Run test to verify it passes**

```bash
bun test test/verify.test.ts
```

Expected: 4 pass.

**Step 5: Commit**

```bash
git add src/gitlab/verify.ts test/verify.test.ts
git commit -m "feat: add gitlab webhook token verification"
```

---

## Task 5: Dedup store (bun:sqlite)

**Files:**
- Create: `src/store/dedup.ts`
- Create: `test/dedup.test.ts`

**Step 1: Write the failing test**

Create `test/dedup.test.ts`:

```ts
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
```

**Step 2: Run test to verify it fails**

```bash
bun test test/dedup.test.ts
```

Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `src/store/dedup.ts`:

```ts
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
```

**Step 4: Run test to verify it passes**

```bash
bun test test/dedup.test.ts
```

Expected: 3 pass.

**Step 5: Commit**

```bash
git add src/store/dedup.ts test/dedup.test.ts
git commit -m "feat: add bun:sqlite-backed dedup store"
```

---

## Task 6: Filters module

**Files:**
- Create: `src/gitlab/filters.ts`
- Create: `src/gitlab/types.ts` (lightweight payload typings)
- Create: `test/filters.test.ts`

The filters answer one question: **given this webhook payload, should we generate a reply?** Each rejection has a clear reason for logging.

**Step 1: Write the types**

Create `src/gitlab/types.ts`:

```ts
// Minimal subset of GitLab webhook payloads we care about.
// See: https://docs.gitlab.com/ee/user/project/integrations/webhook_events.html

export interface GitlabUser {
  username: string;
}

export interface IssueAttributes {
  id: number;
  iid: number;
  action: "open" | "update" | "close" | "reopen" | string;
  title: string;
  description: string;
  updated_at: string;
}

export interface NoteAttributes {
  id: number;
  noteable_type: "Issue" | "MergeRequest" | string;
  note: string;
  updated_at: string;
}

export interface IssueWebhook {
  object_kind: "issue";
  user: GitlabUser;
  project: { id: number };
  object_attributes: IssueAttributes;
}

export interface NoteWebhook {
  object_kind: "note";
  user: GitlabUser;
  project: { id: number };
  object_attributes: NoteAttributes;
  issue?: { iid: number; id: number };
}

export type GitlabWebhook = IssueWebhook | NoteWebhook;
```

**Step 2: Write the failing test**

Create `test/filters.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { shouldReply } from "../src/gitlab/filters.ts";
import type { GitlabWebhook } from "../src/gitlab/types.ts";

const BOT = "wiki-bot";

const issueOpened: GitlabWebhook = {
  object_kind: "issue",
  user: { username: "alice" },
  project: { id: 1 },
  object_attributes: {
    id: 100,
    iid: 1,
    action: "open",
    title: "x",
    description: "y",
    updated_at: "2026-04-29T00:00:00Z",
  },
};

describe("shouldReply", () => {
  it("accepts a new issue from a non-bot user", () => {
    expect(shouldReply(issueOpened, BOT)).toEqual({ reply: true });
  });

  it("rejects issue update", () => {
    const ev: GitlabWebhook = {
      ...issueOpened,
      object_attributes: { ...issueOpened.object_attributes, action: "update" },
    };
    expect(shouldReply(ev, BOT).reply).toBe(false);
  });

  it("rejects issue authored by the bot", () => {
    const ev: GitlabWebhook = { ...issueOpened, user: { username: BOT } };
    expect(shouldReply(ev, BOT).reply).toBe(false);
  });

  it("accepts a comment that mentions the bot", () => {
    const ev: GitlabWebhook = {
      object_kind: "note",
      user: { username: "alice" },
      project: { id: 1 },
      object_attributes: {
        id: 200,
        noteable_type: "Issue",
        note: "Hey @wiki-bot can you help?",
        updated_at: "2026-04-29T00:00:00Z",
      },
      issue: { iid: 1, id: 100 },
    };
    expect(shouldReply(ev, BOT).reply).toBe(true);
  });

  it("rejects a comment without bot mention", () => {
    const ev: GitlabWebhook = {
      object_kind: "note",
      user: { username: "alice" },
      project: { id: 1 },
      object_attributes: {
        id: 200,
        noteable_type: "Issue",
        note: "Just a regular comment",
        updated_at: "2026-04-29T00:00:00Z",
      },
      issue: { iid: 1, id: 100 },
    };
    expect(shouldReply(ev, BOT).reply).toBe(false);
  });

  it("rejects a note authored by the bot itself", () => {
    const ev: GitlabWebhook = {
      object_kind: "note",
      user: { username: BOT },
      project: { id: 1 },
      object_attributes: {
        id: 200,
        noteable_type: "Issue",
        note: "@wiki-bot self-mention loop trap",
        updated_at: "2026-04-29T00:00:00Z",
      },
      issue: { iid: 1, id: 100 },
    };
    expect(shouldReply(ev, BOT).reply).toBe(false);
  });

  it("rejects a note on a merge request", () => {
    const ev: GitlabWebhook = {
      object_kind: "note",
      user: { username: "alice" },
      project: { id: 1 },
      object_attributes: {
        id: 200,
        noteable_type: "MergeRequest",
        note: "@wiki-bot help",
        updated_at: "2026-04-29T00:00:00Z",
      },
    };
    expect(shouldReply(ev, BOT).reply).toBe(false);
  });
});
```

**Step 3: Run test to verify it fails**

```bash
bun test test/filters.test.ts
```

Expected: FAIL — module not found.

**Step 4: Write minimal implementation**

Create `src/gitlab/filters.ts`:

```ts
import type { GitlabWebhook } from "./types.ts";

export type FilterResult = { reply: true } | { reply: false; reason: string };

export function shouldReply(ev: GitlabWebhook, botUsername: string): FilterResult {
  if (ev.user.username === botUsername) {
    return { reply: false, reason: "author_is_bot" };
  }

  if (ev.object_kind === "issue") {
    if (ev.object_attributes.action !== "open") {
      return { reply: false, reason: "issue_action_not_open" };
    }
    return { reply: true };
  }

  if (ev.object_kind === "note") {
    if (ev.object_attributes.noteable_type !== "Issue") {
      return { reply: false, reason: "note_not_on_issue" };
    }
    const mention = `@${botUsername}`;
    if (!ev.object_attributes.note.includes(mention)) {
      return { reply: false, reason: "no_bot_mention" };
    }
    return { reply: true };
  }

  return { reply: false, reason: "unknown_object_kind" };
}
```

**Step 5: Run test to verify it passes**

```bash
bun test test/filters.test.ts
```

Expected: 7 pass.

**Step 6: Commit**

```bash
git add src/gitlab/filters.ts src/gitlab/types.ts test/filters.test.ts
git commit -m "feat: add gitlab webhook filter rules"
```

---

## Task 7: Concurrency-capped in-process queue

**Files:**
- Create: `src/bot/queue.ts`
- Create: `test/queue.test.ts`

**Step 1: Write the failing test**

Create `test/queue.test.ts`:

```ts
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
```

**Step 2: Run test to verify it fails**

```bash
bun test test/queue.test.ts
```

Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `src/bot/queue.ts`:

```ts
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
```

**Step 4: Run test to verify it passes**

```bash
bun test test/queue.test.ts
```

Expected: 3 pass.

**Step 5: Commit**

```bash
git add src/bot/queue.ts test/queue.test.ts
git commit -m "feat: add concurrency-capped in-process queue"
```

---

## Task 8: Vault loader (walk dir + parse markdown)

**Files:**
- Create: `src/wiki/loader.ts`
- Create: `test/wiki-loader.test.ts`
- Create: `test/fixtures/vault/note-a.md` (test fixture)
- Create: `test/fixtures/vault/folder/note-b.md` (test fixture)

**Step 1: Create test fixtures**

Create `test/fixtures/vault/note-a.md`:

```markdown
---
title: Internal SSO setup
tags: [auth, internal]
---

# Internal SSO setup

We use Keycloak for SSO. The realm is `acme-corp`.
```

Create `test/fixtures/vault/folder/note-b.md`:

```markdown
# Database migration policy

All DB migrations must be reversible. Use the `reversible_migration` helper.
```

(No frontmatter on this one — that's intentional, to test that case.)

**Step 2: Write the failing test**

Create `test/wiki-loader.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { loadVault } from "../src/wiki/loader.ts";

describe("loadVault", () => {
  it("loads markdown files recursively with frontmatter parsed", async () => {
    const notes = await loadVault("test/fixtures/vault");
    expect(notes).toHaveLength(2);
    const a = notes.find((n) => n.path.endsWith("note-a.md"));
    const b = notes.find((n) => n.path.endsWith("note-b.md"));
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a!.frontmatter.title).toBe("Internal SSO setup");
    expect(a!.body).toContain("Keycloak");
    expect(b!.frontmatter).toEqual({});
    expect(b!.body).toContain("reversible_migration");
  });

  it("derives a title from filename when no frontmatter title", async () => {
    const notes = await loadVault("test/fixtures/vault");
    const b = notes.find((n) => n.path.endsWith("note-b.md"))!;
    expect(b.title).toBe("note-b");
  });

  it("uses frontmatter title when present", async () => {
    const notes = await loadVault("test/fixtures/vault");
    const a = notes.find((n) => n.path.endsWith("note-a.md"))!;
    expect(a.title).toBe("Internal SSO setup");
  });
});
```

**Step 3: Run test to verify it fails**

```bash
bun test test/wiki-loader.test.ts
```

Expected: FAIL — module not found.

**Step 4: Write minimal implementation**

Create `src/wiki/loader.ts`:

```ts
import { readdir, readFile } from "node:fs/promises";
import { join, basename, extname, relative } from "node:path";
import matter from "gray-matter";

export interface Note {
  /** Absolute or relative path on disk. */
  path: string;
  /** Path relative to the vault root, used for citations. */
  relativePath: string;
  /** Display title — frontmatter `title` if present, else filename without extension. */
  title: string;
  /** Parsed frontmatter object. Empty object if none. */
  frontmatter: Record<string, unknown>;
  /** Markdown body with frontmatter stripped. */
  body: string;
}

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      yield* walk(full);
    } else if (e.isFile() && extname(e.name).toLowerCase() === ".md") {
      yield full;
    }
  }
}

export async function loadVault(rootDir: string): Promise<Note[]> {
  const notes: Note[] = [];
  for await (const path of walk(rootDir)) {
    const raw = await readFile(path, "utf-8");
    const parsed = matter(raw);
    const fm = (parsed.data ?? {}) as Record<string, unknown>;
    const fmTitle = typeof fm.title === "string" ? fm.title : undefined;
    notes.push({
      path,
      relativePath: relative(rootDir, path).replace(/\\/g, "/"),
      title: fmTitle ?? basename(path, extname(path)),
      frontmatter: fm,
      body: parsed.content,
    });
  }
  return notes;
}
```

**Step 5: Run test to verify it passes**

```bash
bun test test/wiki-loader.test.ts
```

Expected: 3 pass.

**Step 6: Commit**

```bash
git add src/wiki/loader.ts test/wiki-loader.test.ts test/fixtures/vault/
git commit -m "feat: add vault loader with markdown frontmatter parsing"
```

---

## Task 9: BM25-style index over the vault (flexsearch)

**Files:**
- Create: `src/wiki/index.ts`
- Create: `test/wiki-index.test.ts`

**Step 1: Write the failing test**

Create `test/wiki-index.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { createWikiIndex } from "../src/wiki/index.ts";
import type { Note } from "../src/wiki/loader.ts";

const notes: Note[] = [
  {
    path: "/v/sso.md",
    relativePath: "auth/sso.md",
    title: "Internal SSO setup",
    frontmatter: {},
    body: "We use Keycloak for SSO. The realm is acme-corp.",
  },
  {
    path: "/v/migrations.md",
    relativePath: "db/migrations.md",
    title: "Database migration policy",
    frontmatter: {},
    body: "All DB migrations must be reversible. Use the reversible_migration helper.",
  },
  {
    path: "/v/onboarding.md",
    relativePath: "people/onboarding.md",
    title: "Onboarding new engineers",
    frontmatter: {},
    body: "First, set up your laptop. Then read the runbook.",
  },
];

describe("createWikiIndex", () => {
  it("returns relevant notes for a query", () => {
    const idx = createWikiIndex(notes);
    const hits = idx.search("how do I configure SSO with keycloak", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].relativePath).toBe("auth/sso.md");
  });

  it("returns empty array for an unrelated query", () => {
    const idx = createWikiIndex(notes);
    const hits = idx.search("tropical fruit recipes", 5);
    expect(hits).toEqual([]);
  });

  it("limits results by topK", () => {
    const idx = createWikiIndex(notes);
    const hits = idx.search("the", 1);
    expect(hits.length).toBeLessThanOrEqual(1);
  });
});
```

**Step 2: Run test to verify it fails**

```bash
bun test test/wiki-index.test.ts
```

Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `src/wiki/index.ts`:

```ts
// Use the bare CJS export. Flexsearch's TS typings sometimes lag.
import FlexSearchPkg from "flexsearch";
import type { Note } from "./loader.ts";

const { Document } = FlexSearchPkg as unknown as {
  Document: new (opts: unknown) => {
    add(id: number, doc: Record<string, unknown>): void;
    search(query: string, opts?: { limit?: number }): Array<{
      field: string;
      result: number[];
    }>;
  };
};

export interface WikiHit {
  relativePath: string;
  title: string;
  excerpt: string;
}

export interface WikiIndex {
  search(query: string, topK: number): WikiHit[];
}

const EXCERPT_CHARS = 320;

function buildExcerpt(body: string, query: string): string {
  // naive: try to center the excerpt around the first matching token
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const lowerBody = body.toLowerCase();
  let center = -1;
  for (const t of tokens) {
    const idx = lowerBody.indexOf(t);
    if (idx !== -1) {
      center = idx;
      break;
    }
  }
  if (center === -1) {
    return body.slice(0, EXCERPT_CHARS).trim() + (body.length > EXCERPT_CHARS ? "…" : "");
  }
  const half = Math.floor(EXCERPT_CHARS / 2);
  const start = Math.max(0, center - half);
  const end = Math.min(body.length, start + EXCERPT_CHARS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < body.length ? "…" : "";
  return prefix + body.slice(start, end).trim() + suffix;
}

export function createWikiIndex(notes: Note[]): WikiIndex {
  const doc = new Document({
    document: {
      id: "id",
      index: ["title", "body"],
      store: ["relativePath", "title", "body"],
    },
    tokenize: "forward",
  });

  notes.forEach((n, i) => {
    doc.add(i, {
      id: i,
      title: n.title,
      body: n.body,
      relativePath: n.relativePath,
    });
  });

  return {
    search(query, topK) {
      const raw = doc.search(query, { limit: topK });
      // Merge ids across all matched fields, preserving rank order.
      const seen = new Set<number>();
      const ordered: number[] = [];
      for (const fr of raw) {
        for (const id of fr.result) {
          if (!seen.has(id)) {
            seen.add(id);
            ordered.push(id);
            if (ordered.length >= topK) break;
          }
        }
        if (ordered.length >= topK) break;
      }
      return ordered.map((id) => {
        const n = notes[id]!;
        return {
          relativePath: n.relativePath,
          title: n.title,
          excerpt: buildExcerpt(n.body, query),
        };
      });
    },
  };
}
```

**Step 4: Run test to verify it passes**

```bash
bun test test/wiki-index.test.ts
```

Expected: 3 pass. If the "unrelated query" test fails because flexsearch returns something for `"the"`, tighten the test query (e.g., `"xyzqqq foo bar"`).

**Step 5: Commit**

```bash
git add src/wiki/index.ts test/wiki-index.test.ts
git commit -m "feat: add flexsearch-backed wiki index"
```

---

## Task 10: Vault watcher (chokidar → rebuild on change)

**Files:**
- Create: `src/wiki/watcher.ts`

This task has no automated test — chokidar timing is flaky in tests. We'll smoke-test manually instead.

**Step 1: Write implementation**

Create `src/wiki/watcher.ts`:

```ts
import chokidar from "chokidar";
import { loadVault } from "./loader.ts";
import { createWikiIndex, type WikiIndex } from "./index.ts";
import { log } from "../lib/log.ts";

export interface VaultManager {
  current(): WikiIndex;
  stop(): Promise<void>;
}

export async function startVaultWatcher(rootDir: string): Promise<VaultManager> {
  let notes = await loadVault(rootDir);
  let index = createWikiIndex(notes);
  log.info({ vaultPath: rootDir, count: notes.length }, "vault loaded");

  let rebuildTimer: NodeJS.Timeout | null = null;
  const scheduleRebuild = () => {
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(async () => {
      try {
        notes = await loadVault(rootDir);
        index = createWikiIndex(notes);
        log.info({ count: notes.length }, "vault index rebuilt");
      } catch (err) {
        log.error({ err }, "vault rebuild failed");
      }
    }, 250);
  };

  const watcher = chokidar.watch(rootDir, {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 200 },
  });
  watcher.on("add", scheduleRebuild);
  watcher.on("change", scheduleRebuild);
  watcher.on("unlink", scheduleRebuild);

  return {
    current: () => index,
    stop: async () => {
      if (rebuildTimer) clearTimeout(rebuildTimer);
      await watcher.close();
    },
  };
}
```

**Step 2: Smoke test manually**

```bash
bun -e '
import { startVaultWatcher } from "./src/wiki/watcher.ts";
const mgr = await startVaultWatcher("test/fixtures/vault");
console.log(mgr.current().search("keycloak", 3));
await mgr.stop();
'
```

Expected: prints one or more search hits for `keycloak`.

**Step 3: Commit**

```bash
git add src/wiki/watcher.ts
git commit -m "feat: add chokidar vault watcher"
```

---

## Task 11: GitLab REST client (post note + fetch notes)

**Files:**
- Create: `src/gitlab/client.ts`
- Create: `test/gitlab-client.test.ts`

We test against a fake `fetch` so we don't hit a real GitLab.

**Step 1: Write the failing test**

Create `test/gitlab-client.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { createGitlabClient } from "../src/gitlab/client.ts";

describe("gitlab client", () => {
  it("posts a note to the correct URL with auth", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ id: 99 }), { status: 201 });
    };

    const c = createGitlabClient({
      baseUrl: "http://gitlab.local",
      token: "glpat-x",
      fetchImpl: fakeFetch,
    });
    const res = await c.postIssueNote(7, 12, "hello");
    expect(res.id).toBe(99);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://gitlab.local/api/v4/projects/7/issues/12/notes");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["PRIVATE-TOKEN"]).toBe("glpat-x");
  });

  it("retries on 5xx and eventually succeeds", async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = async () => {
      attempts++;
      if (attempts < 3) return new Response("err", { status: 503 });
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    };
    const c = createGitlabClient({
      baseUrl: "http://gitlab.local",
      token: "t",
      fetchImpl: fakeFetch,
      retryDelayMs: () => 0,
    });
    const res = await c.postIssueNote(1, 1, "x");
    expect(res.id).toBe(1);
    expect(attempts).toBe(3);
  });

  it("throws on 4xx without retry", async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = async () => {
      attempts++;
      return new Response("nope", { status: 401 });
    };
    const c = createGitlabClient({
      baseUrl: "http://gitlab.local",
      token: "t",
      fetchImpl: fakeFetch,
    });
    await expect(c.postIssueNote(1, 1, "x")).rejects.toThrow(/401/);
    expect(attempts).toBe(1);
  });
});
```

**Step 2: Run test to verify it fails**

```bash
bun test test/gitlab-client.test.ts
```

Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `src/gitlab/client.ts`:

```ts
export interface GitlabClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  /** Returns delay in ms for the (zero-indexed) attempt. Default: exp backoff. */
  retryDelayMs?: (attempt: number) => number;
  maxRetries?: number;
}

export interface IssueNote {
  id: number;
  body?: string;
  author?: { username: string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEFAULT_DELAY = (a: number) => 1000 * Math.pow(2, a);

export interface GitlabClient {
  postIssueNote(projectId: number, issueIid: number, body: string): Promise<IssueNote>;
  listIssueNotes(projectId: number, issueIid: number): Promise<IssueNote[]>;
}

export function createGitlabClient(opts: GitlabClientOptions): GitlabClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const delay = opts.retryDelayMs ?? DEFAULT_DELAY;
  const maxRetries = opts.maxRetries ?? 3;

  async function call(
    method: "GET" | "POST",
    path: string,
    body?: unknown
  ): Promise<unknown> {
    const url = `${opts.baseUrl}${path}`;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetchImpl(url, {
        method,
        headers: {
          "PRIVATE-TOKEN": opts.token,
          "Content-Type": "application/json",
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return res.json();
      if (res.status >= 500 && attempt < maxRetries) {
        lastErr = new Error(`gitlab ${res.status}`);
        await sleep(delay(attempt));
        continue;
      }
      throw new Error(`gitlab ${res.status}: ${await res.text()}`);
    }
    throw lastErr ?? new Error("gitlab retries exhausted");
  }

  return {
    async postIssueNote(projectId, issueIid, body) {
      return call(
        "POST",
        `/api/v4/projects/${projectId}/issues/${issueIid}/notes`,
        { body }
      ) as Promise<IssueNote>;
    },
    async listIssueNotes(projectId, issueIid) {
      return call(
        "GET",
        `/api/v4/projects/${projectId}/issues/${issueIid}/notes?per_page=20&order_by=created_at&sort=desc`
      ) as Promise<IssueNote[]>;
    },
  };
}
```

**Step 4: Run test to verify it passes**

```bash
bun test test/gitlab-client.test.ts
```

Expected: 3 pass.

**Step 5: Commit**

```bash
git add src/gitlab/client.ts test/gitlab-client.test.ts
git commit -m "feat: add gitlab rest client with retry"
```

---

## Task 12: search_wiki tool (the LLM-callable tool)

**Files:**
- Create: `src/bot/tools/searchWiki.ts`
- Create: `test/searchWiki.test.ts`

The tool is a thin function wrapping the wiki index. It returns a markdown-formatted string the LLM can read directly. We define it with `defineTool` (zod schema) when we wire it in Task 14 — for testing logic, we keep the inner search function pure.

**Step 1: Write the failing test**

Create `test/searchWiki.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { searchWikiHandler } from "../src/bot/tools/searchWiki.ts";
import type { WikiIndex, WikiHit } from "../src/wiki/index.ts";

function fakeIndex(hits: WikiHit[]): WikiIndex {
  return { search: () => hits };
}

describe("searchWikiHandler", () => {
  it("returns markdown blocks with title, path, excerpt", async () => {
    const idx = fakeIndex([
      {
        relativePath: "auth/sso.md",
        title: "SSO setup",
        excerpt: "We use Keycloak for SSO.",
      },
    ]);
    const out = await searchWikiHandler({ query: "sso" }, () => idx);
    expect(out).toContain("auth/sso.md");
    expect(out).toContain("SSO setup");
    expect(out).toContain("Keycloak");
  });

  it("returns a clear no-match message", async () => {
    const idx = fakeIndex([]);
    const out = await searchWikiHandler({ query: "nothing" }, () => idx);
    expect(out.toLowerCase()).toContain("no matches");
  });
});
```

**Step 2: Run test to verify it fails**

```bash
bun test test/searchWiki.test.ts
```

Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `src/bot/tools/searchWiki.ts`:

```ts
import { z } from "zod";
import { defineTool } from "@github/copilot-sdk";
import type { WikiIndex } from "../../wiki/index.ts";

export const searchWikiParameters = z.object({
  query: z.string().min(1).describe("The search query — usually a paraphrase of the issue text."),
});

export type SearchWikiArgs = z.infer<typeof searchWikiParameters>;

const TOP_K = 5;

export async function searchWikiHandler(
  args: SearchWikiArgs,
  getIndex: () => WikiIndex
): Promise<string> {
  const hits = getIndex().search(args.query, TOP_K);
  if (hits.length === 0) {
    return "No matches in the internal wiki.";
  }
  return hits
    .map(
      (h, i) =>
        `### Result ${i + 1}: ${h.title}\n` +
        `**Path:** \`${h.relativePath}\`\n\n` +
        `${h.excerpt}\n`
    )
    .join("\n---\n\n");
}

export function buildSearchWikiTool(getIndex: () => WikiIndex) {
  return defineTool("search_wiki", {
    description:
      "Search the internal Obsidian wiki for notes relevant to the user's question. " +
      "Use ONLY when the question looks like it's about internal tools, processes, " +
      "project-specific conventions, or domain-specific decisions. " +
      "Do NOT use for general programming questions.",
    parameters: searchWikiParameters,
    handler: (args) => searchWikiHandler(args, getIndex),
  });
}
```

**Step 4: Run test to verify it passes**

```bash
bun test test/searchWiki.test.ts
```

Expected: 2 pass.

**Step 5: Commit**

```bash
git add src/bot/tools/searchWiki.ts test/searchWiki.test.ts
git commit -m "feat: add search_wiki tool wrapping the wiki index"
```

---

## Task 13: Prompts module

**Files:**
- Create: `src/bot/prompts.ts`
- Create: `test/prompts.test.ts`

**Step 1: Write the failing test**

Create `test/prompts.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { buildSystemPrompt, buildIssuePrompt, buildCommentPrompt } from "../src/bot/prompts.ts";

describe("prompts", () => {
  it("system prompt mentions search_wiki and the cite-or-decline rule", () => {
    const sys = buildSystemPrompt({ botUsername: "wiki-bot" });
    expect(sys).toContain("search_wiki");
    expect(sys).toContain("cite");
    expect(sys.toLowerCase()).toContain("don't have enough");
  });

  it("issue prompt includes title and body", () => {
    const p = buildIssuePrompt({
      title: "How do I deploy the worker?",
      body: "I'm new and confused.",
      author: "alice",
    });
    expect(p).toContain("How do I deploy the worker?");
    expect(p).toContain("alice");
    expect(p).toContain("I'm new and confused.");
  });

  it("comment prompt includes thread context", () => {
    const p = buildCommentPrompt({
      issueTitle: "Deploy question",
      issueBody: "How do I deploy?",
      commentBody: "@wiki-bot any update?",
      threadContext: ["alice: tried docker", "wiki-bot: see /deploy.md"],
      author: "bob",
    });
    expect(p).toContain("Deploy question");
    expect(p).toContain("@wiki-bot any update?");
    expect(p).toContain("alice: tried docker");
    expect(p).toContain("bob");
  });
});
```

**Step 2: Run test to verify it fails**

```bash
bun test test/prompts.test.ts
```

Expected: FAIL.

**Step 3: Write minimal implementation**

Create `src/bot/prompts.ts`:

```ts
export interface SystemPromptInput {
  botUsername: string;
}

export function buildSystemPrompt({ botUsername }: SystemPromptInput): string {
  return `You are @${botUsername}, an automated GitLab issue-reply bot for an internal team.

You have access to a tool \`search_wiki(query)\` that searches an internal Obsidian
knowledge base of ~100 markdown notes. Use it ONLY when the question looks like it's
about internal tools, internal processes, project-specific conventions, or
domain-specific decisions for THIS team.

Do NOT use it for general programming questions you can already answer well.

Rules:
- If you used the wiki, cite the note path(s) you relied on (e.g. "see auth/sso.md").
- If you don't have enough information to answer confidently, say so plainly.
  Do NOT make things up.
- Keep replies under ~250 words unless the question genuinely needs more.
- Use markdown. Use code blocks for code.
- Be friendly but concise.`;
}

export interface IssuePromptInput {
  title: string;
  body: string;
  author: string;
}

export function buildIssuePrompt({ title, body, author }: IssuePromptInput): string {
  return `A new GitLab issue was just opened by @${author}.

Title: ${title}

Body:
${body}

Please reply.`;
}

export interface CommentPromptInput {
  issueTitle: string;
  issueBody: string;
  commentBody: string;
  threadContext: string[];
  author: string;
}

export function buildCommentPrompt(input: CommentPromptInput): string {
  const ctx =
    input.threadContext.length > 0
      ? `\n\nRecent thread (newest last):\n${input.threadContext.map((l) => `- ${l}`).join("\n")}`
      : "";
  return `A GitLab user @${input.author} just mentioned you in a comment on an existing issue.

Issue title: ${input.issueTitle}

Original issue body:
${input.issueBody}

The comment that mentioned you:
${input.commentBody}${ctx}

Please reply to the comment.`;
}
```

**Step 4: Run test to verify it passes**

```bash
bun test test/prompts.test.ts
```

Expected: 3 pass.

**Step 5: Commit**

```bash
git add src/bot/prompts.ts test/prompts.test.ts
git commit -m "feat: add prompt builders for issue and comment events"
```

---

## Task 14: Orchestrator (one event → one reply)

**Files:**
- Create: `src/bot/orchestrator.ts`
- Create: `test/orchestrator.test.ts`

The orchestrator is the only place that talks to `copilot-sdk` directly. We make the SDK injectable so we can mock it in tests.

**Step 1: Write the failing test**

Create `test/orchestrator.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { createOrchestrator } from "../src/bot/orchestrator.ts";
import type { GitlabClient } from "../src/gitlab/client.ts";
import type { GitlabWebhook } from "../src/gitlab/types.ts";
import type { WikiIndex } from "../src/wiki/index.ts";

const FAKE_REPLY = "Sure, here's the answer.";

function fakeCopilot() {
  return {
    createSession: async () => ({
      sendAndWait: async () => ({ data: { content: FAKE_REPLY } }),
      disconnect: async () => {},
    }),
    stop: async () => {},
  };
}

function fakeIndex(): WikiIndex {
  return { search: () => [] };
}

describe("orchestrator", () => {
  it("posts a reply for a new issue", async () => {
    const posts: Array<{ projectId: number; iid: number; body: string }> = [];
    const gitlab: GitlabClient = {
      postIssueNote: async (projectId, iid, body) => {
        posts.push({ projectId, iid, body });
        return { id: 1 };
      },
      listIssueNotes: async () => [],
    };
    const orch = createOrchestrator({
      copilot: fakeCopilot() as never,
      gitlab,
      getIndex: fakeIndex,
      botUsername: "wiki-bot",
      model: "claude-sonnet-4.5",
      dryRun: false,
    });

    const ev: GitlabWebhook = {
      object_kind: "issue",
      user: { username: "alice" },
      project: { id: 7 },
      object_attributes: {
        id: 100,
        iid: 12,
        action: "open",
        title: "How to deploy?",
        description: "I'm stuck",
        updated_at: "2026-04-29T00:00:00Z",
      },
    };
    await orch.handle(ev);
    expect(posts).toHaveLength(1);
    expect(posts[0].projectId).toBe(7);
    expect(posts[0].iid).toBe(12);
    expect(posts[0].body).toContain(FAKE_REPLY);
    expect(posts[0].body).toContain("auto-reply");
  });

  it("does NOT post when dryRun=true", async () => {
    const posts: Array<unknown> = [];
    const gitlab: GitlabClient = {
      postIssueNote: async () => {
        posts.push(1);
        return { id: 1 };
      },
      listIssueNotes: async () => [],
    };
    const orch = createOrchestrator({
      copilot: fakeCopilot() as never,
      gitlab,
      getIndex: fakeIndex,
      botUsername: "wiki-bot",
      model: "claude-sonnet-4.5",
      dryRun: true,
    });
    await orch.handle({
      object_kind: "issue",
      user: { username: "alice" },
      project: { id: 7 },
      object_attributes: {
        id: 100,
        iid: 12,
        action: "open",
        title: "x",
        description: "y",
        updated_at: "2026-04-29T00:00:00Z",
      },
    });
    expect(posts).toHaveLength(0);
  });
});
```

**Step 2: Run test to verify it fails**

```bash
bun test test/orchestrator.test.ts
```

Expected: FAIL.

**Step 3: Write minimal implementation**

Create `src/bot/orchestrator.ts`:

```ts
import { approveAll } from "@github/copilot-sdk";
import type { CopilotClient } from "@github/copilot-sdk";
import type { GitlabClient } from "../gitlab/client.ts";
import type { GitlabWebhook } from "../gitlab/types.ts";
import type { WikiIndex } from "../wiki/index.ts";
import { buildSearchWikiTool } from "./tools/searchWiki.ts";
import {
  buildSystemPrompt,
  buildIssuePrompt,
  buildCommentPrompt,
} from "./prompts.ts";
import { log } from "../lib/log.ts";

export interface OrchestratorOptions {
  copilot: CopilotClient;
  gitlab: GitlabClient;
  getIndex: () => WikiIndex;
  botUsername: string;
  model: string;
  dryRun: boolean;
}

export interface Orchestrator {
  handle(event: GitlabWebhook): Promise<void>;
}

const FOOTER = (botUsername: string) =>
  `\n\n---\n_🤖 auto-reply from @${botUsername} — mention me to follow up_`;

export function createOrchestrator(opts: OrchestratorOptions): Orchestrator {
  return {
    async handle(event) {
      const t0 = Date.now();
      const projectId = event.project.id;

      const userPrompt =
        event.object_kind === "issue"
          ? buildIssuePrompt({
              title: event.object_attributes.title,
              body: event.object_attributes.description ?? "",
              author: event.user.username,
            })
          : await buildCommentPromptFromEvent(event, opts.gitlab, opts.botUsername);

      const issueIid =
        event.object_kind === "issue"
          ? event.object_attributes.iid
          : event.issue?.iid;

      if (!issueIid) {
        log.warn({ event }, "comment event missing issue iid; skipping");
        return;
      }

      const session = await opts.copilot.createSession({
        model: opts.model,
        tools: [buildSearchWikiTool(opts.getIndex)],
        onPermissionRequest: approveAll,
        systemMessage: { append: buildSystemPrompt({ botUsername: opts.botUsername }) },
      } as never);

      try {
        const result = await session.sendAndWait({ prompt: userPrompt });
        const content = result?.data.content?.trim();
        if (!content) {
          log.warn({ projectId, issueIid }, "empty LLM reply; skipping post");
          return;
        }

        const body = content + FOOTER(opts.botUsername);

        if (opts.dryRun) {
          log.info({ projectId, issueIid, body }, "DRY RUN: would post");
          return;
        }

        await opts.gitlab.postIssueNote(projectId, issueIid, body);
        log.info(
          { projectId, issueIid, latencyMs: Date.now() - t0 },
          "posted reply"
        );
      } finally {
        await session.disconnect?.();
      }
    },
  };
}

async function buildCommentPromptFromEvent(
  event: Extract<GitlabWebhook, { object_kind: "note" }>,
  gitlab: GitlabClient,
  botUsername: string
): Promise<string> {
  const issueIid = event.issue?.iid;
  let threadContext: string[] = [];
  if (issueIid) {
    try {
      const notes = await gitlab.listIssueNotes(event.project.id, issueIid);
      threadContext = notes
        .slice(0, 20)
        .reverse()
        .map((n) => `${n.author?.username ?? "?"}: ${n.body ?? ""}`);
    } catch {
      // best-effort context only
    }
  }
  return buildCommentPrompt({
    issueTitle: "(unavailable from webhook payload)",
    issueBody: "(unavailable from webhook payload)",
    commentBody: event.object_attributes.note,
    threadContext,
    author: event.user.username,
  });
}

// Re-export for downstream usage (avoid an extra import).
export { buildSystemPrompt };
```

> **Note on `systemMessage: { append: ... }`:** The exact shape of `SystemMessageConfig` may differ — check `@github/copilot-sdk` exports if TypeScript complains. If `append` isn't supported, fall back to prepending the system prompt to the user prompt itself (just concatenate with two newlines).

**Step 4: Run test to verify it passes**

```bash
bun test test/orchestrator.test.ts
```

Expected: 2 pass.

**Step 5: Commit**

```bash
git add src/bot/orchestrator.ts test/orchestrator.test.ts
git commit -m "feat: add orchestrator that runs copilot-sdk session and posts reply"
```

---

## Task 15: Webhook route + plumbing

**Files:**
- Create: `src/routes/webhook.ts`
- Create: `test/webhook-route.test.ts`

**Step 1: Write the failing test**

Create `test/webhook-route.test.ts`:

```ts
import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { registerWebhookRoute } from "../src/routes/webhook.ts";

describe("POST /gitlab/webhook", () => {
  it("rejects with 401 on bad token", async () => {
    const app = new Elysia();
    registerWebhookRoute(app, {
      webhookSecret: "good-secret-and-this-is-long-enough",
      botUsername: "wiki-bot",
      onAccept: async () => {},
      hasSeen: () => false,
      markSeen: () => {},
    });

    const res = await app.handle(
      new Request("http://localhost/gitlab/webhook", {
        method: "POST",
        headers: {
          "X-Gitlab-Token": "wrong",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ object_kind: "issue" }),
      })
    );
    expect(res.status).toBe(401);
  });

  it("accepts valid event and calls onAccept once", async () => {
    let accepted = 0;
    const app = new Elysia();
    const SECRET = "good-secret-and-this-is-long-enough";
    registerWebhookRoute(app, {
      webhookSecret: SECRET,
      botUsername: "wiki-bot",
      onAccept: async () => {
        accepted++;
      },
      hasSeen: () => false,
      markSeen: () => {},
    });

    const payload = {
      object_kind: "issue",
      user: { username: "alice" },
      project: { id: 1 },
      object_attributes: {
        id: 1,
        iid: 1,
        action: "open",
        title: "x",
        description: "y",
        updated_at: "2026-04-29T00:00:00Z",
      },
    };

    const res = await app.handle(
      new Request("http://localhost/gitlab/webhook", {
        method: "POST",
        headers: {
          "X-Gitlab-Token": SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      })
    );
    expect(res.status).toBe(200);
    expect(accepted).toBe(1);
  });

  it("dedups redelivered events", async () => {
    let accepted = 0;
    const seenIds = new Set<string>();
    const app = new Elysia();
    const SECRET = "good-secret-and-this-is-long-enough";
    registerWebhookRoute(app, {
      webhookSecret: SECRET,
      botUsername: "wiki-bot",
      onAccept: async () => {
        accepted++;
      },
      hasSeen: (id) => seenIds.has(id),
      markSeen: (id) => {
        seenIds.add(id);
      },
    });

    const payload = {
      object_kind: "issue",
      user: { username: "alice" },
      project: { id: 1 },
      object_attributes: {
        id: 42,
        iid: 1,
        action: "open",
        title: "x",
        description: "y",
        updated_at: "2026-04-29T00:00:00Z",
      },
    };

    const fire = () =>
      app.handle(
        new Request("http://localhost/gitlab/webhook", {
          method: "POST",
          headers: {
            "X-Gitlab-Token": SECRET,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        })
      );

    await fire();
    await fire();
    expect(accepted).toBe(1);
  });

  it("filters out events that should not be replied to", async () => {
    let accepted = 0;
    const app = new Elysia();
    const SECRET = "good-secret-and-this-is-long-enough";
    registerWebhookRoute(app, {
      webhookSecret: SECRET,
      botUsername: "wiki-bot",
      onAccept: async () => {
        accepted++;
      },
      hasSeen: () => false,
      markSeen: () => {},
    });

    const payload = {
      object_kind: "issue",
      user: { username: "wiki-bot" }, // self-authored — should be filtered
      project: { id: 1 },
      object_attributes: {
        id: 1,
        iid: 1,
        action: "open",
        title: "x",
        description: "y",
        updated_at: "2026-04-29T00:00:00Z",
      },
    };
    const res = await app.handle(
      new Request("http://localhost/gitlab/webhook", {
        method: "POST",
        headers: {
          "X-Gitlab-Token": SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      })
    );
    expect(res.status).toBe(200);
    expect(accepted).toBe(0);
  });
});
```

**Step 2: Run test to verify it fails**

```bash
bun test test/webhook-route.test.ts
```

Expected: FAIL.

**Step 3: Write minimal implementation**

Create `src/routes/webhook.ts`:

```ts
import type { Elysia } from "elysia";
import { verifyGitlabToken } from "../gitlab/verify.ts";
import { shouldReply } from "../gitlab/filters.ts";
import type { GitlabWebhook } from "../gitlab/types.ts";
import { log } from "../lib/log.ts";

export interface WebhookRouteOptions {
  webhookSecret: string;
  botUsername: string;
  hasSeen: (id: string) => boolean;
  markSeen: (id: string) => void;
  onAccept: (event: GitlabWebhook) => Promise<void>;
}

function eventId(ev: GitlabWebhook): string {
  if (ev.object_kind === "issue") {
    return `issue:${ev.object_attributes.id}:${ev.object_attributes.updated_at}`;
  }
  return `note:${ev.object_attributes.id}:${ev.object_attributes.updated_at}`;
}

export function registerWebhookRoute(app: Elysia, opts: WebhookRouteOptions): void {
  app.post("/gitlab/webhook", async ({ body, headers, set }) => {
    const token = headers["x-gitlab-token"];
    if (!verifyGitlabToken(token, opts.webhookSecret)) {
      set.status = 401;
      return { error: "invalid_token" };
    }

    const ev = body as GitlabWebhook;
    const decision = shouldReply(ev, opts.botUsername);
    if (!decision.reply) {
      log.debug({ reason: decision.reason, kind: ev.object_kind }, "filtered");
      return { ok: true, filtered: decision.reason };
    }

    const id = eventId(ev);
    if (opts.hasSeen(id)) {
      log.debug({ id }, "dedup hit");
      return { ok: true, deduped: true };
    }
    opts.markSeen(id);

    // Fire-and-forget — never block the webhook ack on LLM work.
    opts.onAccept(ev).catch((err) => log.error({ err, id }, "onAccept failed"));

    return { ok: true };
  });
}
```

**Step 4: Run test to verify it passes**

```bash
bun test test/webhook-route.test.ts
```

Expected: 4 pass. **Note:** Bun timing — fire-and-forget tests may require waiting one tick. If "accepts valid event and calls onAccept once" flakes, add `await new Promise((r) => setTimeout(r, 5))` before the assertion.

**Step 5: Commit**

```bash
git add src/routes/webhook.ts test/webhook-route.test.ts
git commit -m "feat: add /gitlab/webhook route with verify+filter+dedup"
```

---

## Task 16: Server wiring + main entry

**Files:**
- Modify: `src/server.ts` (replace hello-world)
- Create: `README.md`
- Modify: `.env.example` (no change expected, but verify it matches Task 1)

**Step 1: Replace `src/server.ts`**

```ts
import { Elysia } from "elysia";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { CopilotClient } from "@github/copilot-sdk";
import { loadConfig } from "./config.ts";
import { log } from "./lib/log.ts";
import { createDedupStore } from "./store/dedup.ts";
import { createGitlabClient } from "./gitlab/client.ts";
import { startVaultWatcher } from "./wiki/watcher.ts";
import { createOrchestrator } from "./bot/orchestrator.ts";
import { createQueue } from "./bot/queue.ts";
import { registerWebhookRoute } from "./routes/webhook.ts";
import type { GitlabWebhook } from "./gitlab/types.ts";

const cfg = loadConfig();

mkdirSync("data", { recursive: true });
const db = new Database("data/dedup.sqlite");
const dedup = createDedupStore(db);

// Reap old dedup rows hourly. 7-day TTL is plenty for GitLab webhook redelivery.
const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
setInterval(() => dedup.reapOlderThan(Date.now() - SEVEN_DAYS), 60 * 60 * 1000).unref();

const vault = await startVaultWatcher(cfg.VAULT_PATH);
const gitlab = createGitlabClient({ baseUrl: cfg.GITLAB_BASE_URL, token: cfg.GITLAB_TOKEN });

const copilot = new CopilotClient({ logLevel: cfg.LOG_LEVEL });

const orchestrator = createOrchestrator({
  copilot,
  gitlab,
  getIndex: () => vault.current(),
  botUsername: cfg.GITLAB_BOT_USERNAME,
  model: cfg.COPILOT_MODEL,
  dryRun: cfg.BOT_DRY_RUN,
});

const queue = createQueue<GitlabWebhook>({
  concurrency: cfg.MAX_CONCURRENT_SESSIONS,
  handler: (event) => orchestrator.handle(event),
  onError: (err, event) => log.error({ err, kind: event.object_kind }, "orchestrator failed"),
});

const app = new Elysia().get("/health", () => ({ status: "ok", queueDepth: queue.depth() }));

registerWebhookRoute(app, {
  webhookSecret: cfg.GITLAB_WEBHOOK_SECRET,
  botUsername: cfg.GITLAB_BOT_USERNAME,
  hasSeen: (id) => dedup.hasSeen(id),
  markSeen: (id) => dedup.markSeen(id),
  onAccept: async (event) => {
    queue.enqueue(event);
    if (queue.depth() > 100) log.warn({ depth: queue.depth() }, "queue depth high");
  },
});

app.listen(cfg.PORT);

log.info(
  {
    port: cfg.PORT,
    dryRun: cfg.BOT_DRY_RUN,
    vault: cfg.VAULT_PATH,
    model: cfg.COPILOT_MODEL,
  },
  "reply-bot started"
);

const shutdown = async () => {
  log.info("shutting down");
  await vault.stop();
  await copilot.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
```

**Step 2: Write README.md**

Create `README.md`:

```markdown
# reply-bot

Self-hosted GitLab issue-reply bot. Uses GitHub Copilot SDK for LLM responses
and an Obsidian vault as a domain knowledge base.

See `docs/plans/2026-04-29-gitlab-reply-bot-design.md` for the full design.

## Prerequisites

- Bun ≥ 1.1
- GitHub Copilot CLI installed and authenticated (`copilot --version` works)
- A self-hosted GitLab instance reachable from the bot host

## Setup

1. Create a dedicated GitLab user (e.g. `wiki-bot`).
2. Generate a Personal Access Token for that user with scope `api`.
3. Add the bot user as **Reporter** to each project the bot should reply on.
4. In each project (or once at the group level), add a webhook:
   - URL: `http://<bot-host>:3000/gitlab/webhook`
   - Secret token: pick a long random string (use it as `GITLAB_WEBHOOK_SECRET`)
   - Triggers: **Issues events** and **Comments**
5. Copy `.env.example` to `.env` and fill in real values.
6. Point `VAULT_PATH` at your Obsidian vault directory.

## Run

```bash
bun install
bun run dev      # auto-reload
# or
bun run start    # one-shot
```

## First-launch checklist

- Keep `BOT_DRY_RUN=true` for the first 24 hours. The bot will log what it
  *would* post but won't actually post.
- Open a few test issues on a dev project. Check the logs to confirm:
  - The webhook is received (`POST /gitlab/webhook` returns `{ok:true}`)
  - The orchestrator runs (`DRY RUN: would post` log line)
  - The vault loaded (`vault loaded` log line at startup)
- Once you're happy, set `BOT_DRY_RUN=false` and restart.

## Tests

```bash
bun test
```

## Configuration

See `.env.example` for the full list. All vars are validated at startup —
the process refuses to start if anything is missing or malformed.
```

**Step 3: Type-check the whole project**

```bash
bun run typecheck
```

Expected: no errors. (If you hit a type error around `systemMessage: { append: ... }` in the orchestrator, fall back to concatenating the system prompt onto the user prompt — see the note in Task 14.)

**Step 4: Run all tests**

```bash
bun test
```

Expected: all green.

**Step 5: Smoke test the server boots**

Make a fake `.env`:

```bash
cp .env.example .env
```

Then edit `.env` to point `VAULT_PATH=test/fixtures/vault` and set `GITLAB_WEBHOOK_SECRET` to something long. Run:

```bash
bun run start
```

Expected: log lines `vault loaded` and `reply-bot started`. `curl http://localhost:3000/health` → `{"status":"ok","queueDepth":0}`.

If the Copilot CLI authentication isn't set up, the bot might error when actually creating a session — that's fine for the boot smoke test as long as the server starts and the `/health` endpoint responds.

Stop with Ctrl+C.

**Step 6: Commit**

```bash
git add src/server.ts README.md
git commit -m "feat: wire server.ts and document setup"
```

---

## Task 17: Manual end-to-end smoke test

**Files:** none (manual verification)

This task is a **gate** — don't declare the bot done until each item is checked.

### Pre-flight

- [ ] `.env` has real values for GITLAB_BASE_URL, GITLAB_TOKEN, GITLAB_BOT_USERNAME, GITLAB_WEBHOOK_SECRET.
- [ ] `VAULT_PATH` points at the actual vault.
- [ ] `BOT_DRY_RUN=true`.
- [ ] Bot user exists in GitLab and has Reporter access to a test project.
- [ ] Webhook is configured on the test project.

### Steps

1. Start the bot: `bun run start`. Confirm `vault loaded` and `reply-bot started` log lines, and the note count looks right.
2. **In-vault topic:** open an issue whose question has an answer in your vault (e.g., "How does our SSO work?"). Watch the logs:
   - Webhook received
   - `DRY RUN: would post` line appears with a body that **cites a vault path** and references the wiki content
3. **General programming topic:** open an issue like "What's the difference between `==` and `===` in JavaScript?". Logs should show the bot answered **without** calling `search_wiki`.
4. **Self-loop guard:** post a comment on an issue, signed in as the bot user, that says `@wiki-bot test`. Logs should show `filtered: author_is_bot`. No reply.
5. **Mention follow-up:** as a different user, comment `@wiki-bot can you elaborate?` on an existing issue. Logs should show another `would post`.
6. **Dedup:** in the GitLab project's webhook settings, hit "Test" twice. Logs should show one acceptance, then `dedup hit`.
7. **Flip to live:** set `BOT_DRY_RUN=false`, restart. Repeat steps 2 and 5. Confirm comments actually appear in GitLab, signed with the auto-reply footer.

### Then

```bash
git tag -a v0.1.0 -m "v0.1.0: first working bot"
```

(Optional — skip if you don't tag releases yet.)

---

## Out of scope for this plan

These are explicitly NOT to be added now:

- Vector embeddings / semantic search
- Persistent queue (Redis/BullMQ)
- Multi-project or multi-tenant config
- Web UI / dashboard
- Streaming reply
- Rate limiting beyond dedup

If a task tempts you to add any of these, stop and confirm with the user first.

---

## Common failure modes & fixes

- **`bun test` complains about `bun:sqlite`** — make sure `tsconfig.json` has `"types": ["bun-types"]` and `"@types/bun"` is in devDependencies (Task 1).
- **`copilot-sdk` types error on `tools` array** — `defineTool` returns the right shape; if TypeScript fights you, cast as `never` once at the call site (`{ tools: [tool] } as never`) and move on.
- **`flexsearch` ESM/CJS interop** — already handled in Task 9 via the `import * as` + cast pattern. If you see `Document is not a constructor`, check that the import looks exactly like the example.
- **Webhook test times out** — fire-and-forget paths need `await new Promise(r => setTimeout(r, 5))` before assertions. Already noted in Task 15.
- **Bot replies to its own comment** — check `GITLAB_BOT_USERNAME` exactly matches the GitLab username (case-sensitive).

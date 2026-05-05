# Confluence Sync Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Pull 10–20 label-tagged Confluence pages into the Obsidian vault as plain markdown files on a `Bun.cron` schedule, leaving the existing browse-then-read wiki layer unchanged.

**Architecture:** Discovery via Confluence DC CQL search (`label="<LABEL>"`), HTML→markdown via Turndown, atomic-rename writes into `<VAULT_PATH>/confluence/<page-id>.md`, reconciliation pass each tick (write/skip/delete), `Bun.cron(schedule, callback)` in-process scheduler started from `server.ts`. The Confluence integration is opt-in via env vars; absent vars = bot runs as today.

**Tech Stack:** Bun ≥1.3.12, TypeScript, Elysia (existing), `turndown` (new dep), `gray-matter` (existing), zod (existing), chokidar (existing watcher debounce already covers our writes).

**Design reference:** `docs/plans/2026-05-05-confluence-sync-design.md`

**Test convention:** All tests use `bun:test` (`describe`, `expect`, `it` from `"bun:test"`). Tests live under `test/`. Run a single file with `bun test test/<file>.test.ts`. Run a single case with `bun test test/<file>.test.ts -t "<case substring>"`.

---

## Task 0: Read the design doc

**Step 1**

Read `docs/plans/2026-05-05-confluence-sync-design.md` end-to-end. The plan below assumes you've internalised:
- §1 Architecture (which files change)
- §5 Frontmatter shape (the eight fields)
- §6 Sync algorithm (write/skip/delete reconciliation)
- §7 Atomic write semantics
- §10 Error handling matrix

Stop here if anything in the design surprises you. Loop back to the user before writing code.

---

## Task 1: Add `turndown` dependency and bump Bun engine

**Files:**
- Modify: `package.json`

**Step 1: Edit `package.json`**

Add to `dependencies` (alphabetised):

```json
"turndown": "^7.2.0"
```

Add to `devDependencies`:

```json
"@types/turndown": "^5.0.5"
```

Add a top-level field after `"private": true`:

```json
"engines": {
  "bun": ">=1.3.12"
},
```

**Step 2: Install**

Run: `bun install`
Expected: lockfile updated, no errors.

**Step 3: Verify the typecheck still passes**

Run: `bun run typecheck`
Expected: no errors. (Nothing imports turndown yet, so this just confirms we didn't break anything.)

**Step 4: Commit**

```bash
git add package.json bun.lock
git commit -m "chore(deps): add turndown for HTML to markdown conversion"
```

---

## Task 2: Add Confluence config fields with cross-field validation

**Files:**
- Modify: `src/config.ts`
- Test: `test/config.test.ts`

**Step 1: Add failing tests**

Append to `test/config.test.ts` (inside the existing `describe("loadConfig", ...)`):

```typescript
const baseEnv = {
  GITLAB_BASE_URL: "http://gitlab.local",
  GITLAB_TOKEN: "glpat-x",
  GITLAB_BOT_USERNAME: "wiki-bot",
  GITLAB_WEBHOOK_SECRET: "s".repeat(32),
  VAULT_PATH: "/tmp/vault",
};

it("accepts an env with no Confluence fields (Confluence is optional)", () => {
  const cfg = loadConfig(baseEnv);
  expect(cfg.CONFLUENCE_BASE_URL).toBeUndefined();
  expect(cfg.CONFLUENCE_PAT).toBeUndefined();
  expect(cfg.CONFLUENCE_LABEL).toBe("bot-kb");
  expect(cfg.CONFLUENCE_SYNC_CRON).toBe("0 */6 * * *");
  expect(cfg.CONFLUENCE_VAULT_SUBDIR).toBe("confluence");
});

it("accepts both Confluence URL and PAT together", () => {
  const cfg = loadConfig({
    ...baseEnv,
    CONFLUENCE_BASE_URL: "https://confluence.foo.com",
    CONFLUENCE_PAT: "pat-x",
  });
  expect(cfg.CONFLUENCE_BASE_URL).toBe("https://confluence.foo.com");
  expect(cfg.CONFLUENCE_PAT).toBe("pat-x");
});

it("rejects Confluence URL without a PAT", () => {
  expect(() =>
    loadConfig({ ...baseEnv, CONFLUENCE_BASE_URL: "https://confluence.foo.com" }),
  ).toThrow(/CONFLUENCE_PAT/);
});

it("rejects Confluence PAT without a base URL", () => {
  expect(() => loadConfig({ ...baseEnv, CONFLUENCE_PAT: "pat-x" })).toThrow(
    /CONFLUENCE_BASE_URL/,
  );
});
```

**Step 2: Run tests to verify they fail**

Run: `bun test test/config.test.ts`
Expected: the four new tests fail (the schema doesn't know the fields yet).

**Step 3: Implement**

Edit `src/config.ts`. Inside the `z.object({ ... })`, before the closing brace:

```typescript
CONFLUENCE_BASE_URL: z.string().url().optional(),
CONFLUENCE_PAT: z.string().min(1).optional(),
CONFLUENCE_LABEL: z.string().min(1).default("bot-kb"),
CONFLUENCE_SYNC_CRON: z.string().min(1).default("0 */6 * * *"),
CONFLUENCE_VAULT_SUBDIR: z.string().min(1).default("confluence"),
```

Then change the schema to add a refinement after the object:

```typescript
const schema = z
  .object({ /* ... existing + new fields ... */ })
  .superRefine((cfg, ctx) => {
    const hasUrl = !!cfg.CONFLUENCE_BASE_URL;
    const hasPat = !!cfg.CONFLUENCE_PAT;
    if (hasUrl && !hasPat) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["CONFLUENCE_PAT"],
        message: "CONFLUENCE_PAT is required when CONFLUENCE_BASE_URL is set",
      });
    }
    if (hasPat && !hasUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["CONFLUENCE_BASE_URL"],
        message: "CONFLUENCE_BASE_URL is required when CONFLUENCE_PAT is set",
      });
    }
  });
```

**Step 4: Run tests**

Run: `bun test test/config.test.ts`
Expected: all pass.

**Step 5: Commit**

```bash
git add src/config.ts test/config.test.ts
git commit -m "feat(config): add Confluence sync env vars"
```

---

## Task 3: Atomic write helper

**Files:**
- Create: `src/lib/atomicWrite.ts`
- Test: `test/atomic-write.test.ts`

**Step 1: Write the failing test**

Create `test/atomic-write.test.ts`:

```typescript
import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWrite } from "../src/lib/atomicWrite.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "atomic-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("atomicWrite", () => {
  it("creates the file with the given content", async () => {
    await withTempDir(async (dir) => {
      const target = join(dir, "a.md");
      await atomicWrite(target, "hello");
      expect(await readFile(target, "utf-8")).toBe("hello");
    });
  });

  it("overwrites an existing file", async () => {
    await withTempDir(async (dir) => {
      const target = join(dir, "a.md");
      await atomicWrite(target, "v1");
      await atomicWrite(target, "v2");
      expect(await readFile(target, "utf-8")).toBe("v2");
    });
  });

  it("leaves no .tmp file behind on success", async () => {
    await withTempDir(async (dir) => {
      await atomicWrite(join(dir, "a.md"), "x");
      const entries = await readdir(dir);
      expect(entries).toEqual(["a.md"]);
    });
  });
});
```

**Step 2: Run to verify failure**

Run: `bun test test/atomic-write.test.ts`
Expected: fail with "Cannot find module '../src/lib/atomicWrite.ts'".

**Step 3: Implement**

Create `src/lib/atomicWrite.ts`:

```typescript
import { rename, writeFile } from "node:fs/promises";

export async function atomicWrite(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.tmp`;
  await writeFile(tmp, content, "utf-8");
  await rename(tmp, filePath);
}
```

**Step 4: Run tests**

Run: `bun test test/atomic-write.test.ts`
Expected: all 3 pass.

**Step 5: Commit**

```bash
git add src/lib/atomicWrite.ts test/atomic-write.test.ts
git commit -m "feat(lib): add atomic write helper using rename"
```

---

## Task 4: HTML → markdown converter

**Files:**
- Create: `src/confluence/convert.ts`
- Test: `test/confluence-convert.test.ts`

**Step 1: Write the failing test**

Create `test/confluence-convert.test.ts`:

```typescript
import { describe, expect, it } from "bun:test";
import { htmlToMarkdown } from "../src/confluence/convert.ts";

describe("htmlToMarkdown", () => {
  it("converts headings to ATX style", () => {
    expect(htmlToMarkdown("<h1>Hello</h1>")).toContain("# Hello");
    expect(htmlToMarkdown("<h2>World</h2>")).toContain("## World");
  });

  it("converts code blocks to fenced markdown", () => {
    const md = htmlToMarkdown('<pre><code class="lang-ts">const x = 1;</code></pre>');
    expect(md).toContain("```");
    expect(md).toContain("const x = 1;");
  });

  it("converts unordered lists with - markers", () => {
    const md = htmlToMarkdown("<ul><li>a</li><li>b</li></ul>");
    expect(md).toContain("- a");
    expect(md).toContain("- b");
  });

  it("strips Confluence link span wrappers", () => {
    const md = htmlToMarkdown(
      '<span class="confluence-link"><a href="/x">target</a></span>',
    );
    expect(md).toBe("[target](/x)\n");
  });

  it("ends with a single trailing newline", () => {
    const md = htmlToMarkdown("<p>hi</p>");
    expect(md.endsWith("\n")).toBe(true);
    expect(md.endsWith("\n\n")).toBe(false);
  });
});
```

**Step 2: Run to verify failure**

Run: `bun test test/confluence-convert.test.ts`
Expected: fail (module not found).

**Step 3: Implement**

Create `src/confluence/convert.ts`:

```typescript
import TurndownService from "turndown";

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
});

turndown.addRule("strip-confluence-link-spans", {
  filter: (node) =>
    node.nodeName === "SPAN" &&
    typeof (node as HTMLElement).className === "string" &&
    (node as HTMLElement).className.includes("confluence-link"),
  replacement: (content) => content,
});

export function htmlToMarkdown(html: string): string {
  return turndown.turndown(html).trim() + "\n";
}
```

**Step 4: Run tests**

Run: `bun test test/confluence-convert.test.ts`
Expected: all 5 pass.

If `node.classList?.contains` produces a TS error in this environment, the snippet above uses `className.includes` for portability. Use whichever works against the installed `@types/turndown` types — verify with the LSP.

**Step 5: Commit**

```bash
git add src/confluence/convert.ts test/confluence-convert.test.ts
git commit -m "feat(confluence): HTML to markdown via Turndown"
```

---

## Task 5: Confluence client types

**Files:**
- Create: `src/confluence/types.ts`

**Step 1: Implement**

Create `src/confluence/types.ts`:

```typescript
// Subset of Confluence DC REST API response we actually use.
// Verify against the live API at <base>/plugins/servlet/restbrowser
// or by sampling one real response — do not assume fields exist.

export interface ConfluencePage {
  id: string;
  title: string;
  version: { number: number };
  space: { key: string };
  body: { view: { value: string } };
  _links: { webui: string; base?: string };
}

export interface ConfluenceClient {
  searchByLabel(label: string): Promise<ConfluencePage[]>;
}
```

**Step 2: Verify the typecheck**

Run: `bun run typecheck`
Expected: no errors.

**Step 3: Commit**

```bash
git add src/confluence/types.ts
git commit -m "feat(confluence): add client and page type definitions"
```

---

## Task 6: Confluence client — happy path with pagination

**Files:**
- Create: `src/confluence/client.ts`
- Test: `test/confluence-client.test.ts`

**Step 1: Write the failing tests**

Create `test/confluence-client.test.ts`:

```typescript
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { createConfluenceClient } from "../src/confluence/client.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function fakeFetch(responses: Array<{ url: RegExp; body: unknown }>): typeof fetch {
  return (async (url: string) => {
    const match = responses.find((r) => r.url.test(url));
    if (!match) throw new Error(`unexpected fetch: ${url}`);
    return new Response(JSON.stringify(match.body), { status: 200 });
  }) as typeof fetch;
}

describe("createConfluenceClient.searchByLabel", () => {
  it("hits the correct URL with the right auth header", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        auth: ((init?.headers ?? {}) as Record<string, string>).Authorization ?? null,
      });
      return new Response(JSON.stringify({ results: [], _links: {} }), { status: 200 });
    }) as typeof fetch;

    const client = createConfluenceClient({
      baseUrl: "https://confluence.foo.com",
      pat: "pat-x",
    });
    await client.searchByLabel("bot-kb");

    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toContain("/rest/api/content/search");
    expect(calls[0]!.url).toContain('cql=label%3D%22bot-kb%22');
    expect(calls[0]!.url).toContain("expand=body.view%2Cversion%2Cspace");
    expect(calls[0]!.auth).toBe("Bearer pat-x");
  });

  it("follows pagination via _links.next", async () => {
    let call = 0;
    globalThis.fetch = (async () => {
      call++;
      if (call === 1) {
        return new Response(
          JSON.stringify({
            results: [{ id: "1" }],
            _links: { next: "/rest/api/content/search?start=1" },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [{ id: "2" }], _links: {} }), {
        status: 200,
      });
    }) as typeof fetch;

    const client = createConfluenceClient({
      baseUrl: "https://confluence.foo.com",
      pat: "p",
    });
    const pages = await client.searchByLabel("bot-kb");
    expect(pages.map((p) => p.id)).toEqual(["1", "2"]);
  });

  it("throws on non-2xx", async () => {
    globalThis.fetch = (async () =>
      new Response("nope", { status: 401 })) as typeof fetch;

    const client = createConfluenceClient({
      baseUrl: "https://confluence.foo.com",
      pat: "p",
    });
    await expect(client.searchByLabel("bot-kb")).rejects.toThrow(/401/);
  });
});
```

**Step 2: Run to verify failure**

Run: `bun test test/confluence-client.test.ts`
Expected: fail (module not found).

**Step 3: Implement**

Create `src/confluence/client.ts`:

```typescript
import type { ConfluenceClient, ConfluencePage } from "./types.ts";

export interface ConfluenceClientOptions {
  baseUrl: string;
  pat: string;
}

interface SearchResponse {
  results: ConfluencePage[];
  _links: { next?: string; base?: string };
}

export function createConfluenceClient(opts: ConfluenceClientOptions): ConfluenceClient {
  const { baseUrl, pat } = opts;
  const auth = { Authorization: `Bearer ${pat}` };

  async function get(url: string): Promise<SearchResponse> {
    const res = await fetch(url, { headers: auth });
    if (!res.ok) {
      throw new Error(`Confluence ${res.status} ${res.statusText} for ${url}`);
    }
    return (await res.json()) as SearchResponse;
  }

  return {
    async searchByLabel(label: string): Promise<ConfluencePage[]> {
      const cql = encodeURIComponent(`label="${label}"`);
      const expand = encodeURIComponent("body.view,version,space");
      let url: string | undefined =
        `${baseUrl}/rest/api/content/search?cql=${cql}&expand=${expand}&limit=50`;

      const all: ConfluencePage[] = [];
      while (url) {
        const page = await get(url);
        all.push(...page.results);
        url = page._links.next
          ? `${baseUrl}${page._links.next.startsWith("/") ? "" : "/"}${page._links.next}`
          : undefined;
      }
      return all;
    },
  };
}
```

**Step 4: Run tests**

Run: `bun test test/confluence-client.test.ts`
Expected: all 3 pass.

**Step 5: Commit**

```bash
git add src/confluence/client.ts test/confluence-client.test.ts
git commit -m "feat(confluence): client with paginated label search"
```

---

## Task 7: `readLocalIndex` — scan the synced subdir

**Files:**
- Create: `src/confluence/sync.ts` (start with this function only)
- Test: `test/confluence-sync.test.ts` (start file)

**Step 1: Write the failing test**

Create `test/confluence-sync.test.ts`:

```typescript
import { describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLocalIndex } from "../src/confluence/sync.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "sync-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("readLocalIndex", () => {
  it("returns an empty map for a missing directory", async () => {
    await withTempDir(async (dir) => {
      const result = await readLocalIndex(join(dir, "nope"));
      expect(result.size).toBe(0);
    });
  });

  it("indexes files with confluence_page_id frontmatter", async () => {
    await withTempDir(async (dir) => {
      await writeFile(
        join(dir, "1234.md"),
        "---\nconfluence_page_id: \"1234\"\nconfluence_version: 5\n---\nbody",
      );
      const result = await readLocalIndex(dir);
      expect(result.size).toBe(1);
      expect(result.get("1234")?.version).toBe(5);
    });
  });

  it("ignores files without confluence_page_id frontmatter", async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "human.md"), "# Hand-written\n\nbody");
      await writeFile(
        join(dir, "5678.md"),
        "---\nconfluence_page_id: \"5678\"\nconfluence_version: 1\n---\nbody",
      );
      const result = await readLocalIndex(dir);
      expect(Array.from(result.keys())).toEqual(["5678"]);
    });
  });
});
```

**Step 2: Run to verify failure**

Run: `bun test test/confluence-sync.test.ts`
Expected: fail (module not found).

**Step 3: Implement**

Create `src/confluence/sync.ts`:

```typescript
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import matter from "gray-matter";

export interface LocalEntry {
  absolutePath: string;
  version: number;
}

export async function readLocalIndex(dir: string): Promise<Map<string, LocalEntry>> {
  const out = new Map<string, LocalEntry>();
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (!name.endsWith(".md")) continue;
    const absolutePath = join(dir, name);
    const raw = await readFile(absolutePath, "utf-8");
    const fm = matter(raw).data as Record<string, unknown>;
    const id = fm.confluence_page_id;
    const version = fm.confluence_version;
    if (typeof id === "string" && typeof version === "number") {
      out.set(id, { absolutePath, version });
    }
  }
  return out;
}
```

**Step 4: Run tests**

Run: `bun test test/confluence-sync.test.ts`
Expected: all 3 pass.

**Step 5: Commit**

```bash
git add src/confluence/sync.ts test/confluence-sync.test.ts
git commit -m "feat(confluence): readLocalIndex scans synced files by frontmatter"
```

---

## Task 8: `renderNote` — page → frontmatter + markdown body

**Files:**
- Modify: `src/confluence/sync.ts`
- Test: `test/confluence-sync.test.ts`

**Step 1: Add failing tests**

Append to `test/confluence-sync.test.ts`:

```typescript
import { renderNote } from "../src/confluence/sync.ts";
import type { ConfluencePage } from "../src/confluence/types.ts";

const samplePage: ConfluencePage = {
  id: "1234",
  title: "Auth SSO Setup",
  version: { number: 7 },
  space: { key: "ENG" },
  body: { view: { value: "<p>How to configure SAML.</p>" } },
  _links: {
    webui: "/display/ENG/Auth+SSO+Setup",
    base: "https://confluence.foo.com",
  },
};

describe("renderNote", () => {
  it("includes the eight design-spec frontmatter fields", () => {
    const out = renderNote(samplePage, { now: () => new Date("2026-05-05T10:00:00Z") });
    expect(out).toContain('title: "Auth SSO Setup"');
    expect(out).toContain('description:');
    expect(out).toContain("tags:");
    expect(out).toContain("- confluence");
    expect(out).toContain('source: "https://confluence.foo.com/display/ENG/Auth+SSO+Setup"');
    expect(out).toContain('confluence_page_id: "1234"');
    expect(out).toContain("confluence_version: 7");
    expect(out).toContain('confluence_space_key: "ENG"');
    expect(out).toContain('synced_at: "2026-05-05T10:00:00.000Z"');
  });

  it("converts the body and places it after the frontmatter", () => {
    const out = renderNote(samplePage, { now: () => new Date("2026-05-05T10:00:00Z") });
    expect(out).toMatch(/^---\n[\s\S]+?\n---\n\nHow to configure SAML\.\n$/);
  });

  it("trims description to 80 chars with ellipsis", () => {
    const longBody = "<p>" + "x".repeat(200) + "</p>";
    const out = renderNote(
      { ...samplePage, body: { view: { value: longBody } } },
      { now: () => new Date("2026-05-05T10:00:00Z") },
    );
    expect(out).toMatch(/description: "x{80}…"/);
  });
});
```

**Step 2: Run to verify failure**

Run: `bun test test/confluence-sync.test.ts -t renderNote`
Expected: fail (renderNote not exported).

**Step 3: Implement**

Append to `src/confluence/sync.ts`:

```typescript
import type { ConfluencePage } from "./types.ts";
import { htmlToMarkdown } from "./convert.ts";

const SUMMARY_MAX = 80;

export interface RenderNoteOptions {
  now?: () => Date;
}

export function renderNote(page: ConfluencePage, opts: RenderNoteOptions = {}): string {
  const now = (opts.now ?? (() => new Date()))();
  const body = htmlToMarkdown(page.body.view.value);
  const description = deriveDescription(body);
  const sourceBase = page._links.base ?? "";
  const source = `${sourceBase}${page._links.webui}`;

  const fm = [
    "---",
    `title: ${jsonString(page.title)}`,
    `description: ${jsonString(description)}`,
    "tags:",
    "  - confluence",
    `source: ${jsonString(source)}`,
    `confluence_page_id: ${jsonString(page.id)}`,
    `confluence_version: ${page.version.number}`,
    `confluence_space_key: ${jsonString(page.space.key)}`,
    `synced_at: ${jsonString(now.toISOString())}`,
    "---",
    "",
  ].join("\n");

  return `${fm}\n${body}`;
}

function deriveDescription(markdownBody: string): string {
  for (const raw of markdownBody.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (line.startsWith("#")) continue;
    return line.length > SUMMARY_MAX ? `${line.slice(0, SUMMARY_MAX)}…` : line;
  }
  return "";
}

function jsonString(s: string): string {
  // YAML accepts double-quoted strings with JSON-style escaping for our subset
  // (no embedded control chars). Keeps frontmatter parser-friendly.
  return JSON.stringify(s);
}
```

**Step 4: Run tests**

Run: `bun test test/confluence-sync.test.ts -t renderNote`
Expected: all 3 pass.

**Step 5: Commit**

```bash
git add src/confluence/sync.ts test/confluence-sync.test.ts
git commit -m "feat(confluence): renderNote builds frontmatter and converts body"
```

---

## Task 9: `runSync` — write/skip path

**Files:**
- Modify: `src/confluence/sync.ts`
- Test: `test/confluence-sync.test.ts`

**Step 1: Add failing tests**

Append to `test/confluence-sync.test.ts`:

```typescript
import { runSync } from "../src/confluence/sync.ts";
import type { ConfluenceClient } from "../src/confluence/types.ts";

function fakeClient(pages: ConfluencePage[]): ConfluenceClient {
  return { searchByLabel: async () => pages };
}

const page = (id: string, version: number, title = `Page ${id}`): ConfluencePage => ({
  id,
  title,
  version: { number: version },
  space: { key: "ENG" },
  body: { view: { value: `<p>${title} body</p>` } },
  _links: { webui: `/p/${id}`, base: "https://confluence.foo.com" },
});

describe("runSync — write/skip", () => {
  it("writes one file per remote page on cold start", async () => {
    await withTempDir(async (dir) => {
      const result = await runSync({
        client: fakeClient([page("1", 1), page("2", 1), page("3", 1)]),
        label: "bot-kb",
        vaultPath: dir,
        subdir: "confluence",
      });
      expect(result.written.sort()).toEqual(["1.md", "2.md", "3.md"]);
      expect(result.skipped).toEqual([]);
      expect(result.deleted).toEqual([]);
    });
  });

  it("skips pages whose version is unchanged on rerun", async () => {
    await withTempDir(async (dir) => {
      const pages = [page("1", 1), page("2", 1)];
      await runSync({ client: fakeClient(pages), label: "x", vaultPath: dir, subdir: "confluence" });
      const second = await runSync({
        client: fakeClient(pages),
        label: "x",
        vaultPath: dir,
        subdir: "confluence",
      });
      expect(second.written).toEqual([]);
      expect(second.skipped.sort()).toEqual(["1.md", "2.md"]);
    });
  });

  it("rewrites a page whose version bumped", async () => {
    await withTempDir(async (dir) => {
      await runSync({
        client: fakeClient([page("1", 1)]),
        label: "x",
        vaultPath: dir,
        subdir: "confluence",
      });
      const second = await runSync({
        client: fakeClient([page("1", 2)]),
        label: "x",
        vaultPath: dir,
        subdir: "confluence",
      });
      expect(second.written).toEqual(["1.md"]);
      expect(second.skipped).toEqual([]);
    });
  });
});
```

**Step 2: Run to verify failure**

Run: `bun test test/confluence-sync.test.ts -t "write/skip"`
Expected: fail (runSync not exported).

**Step 3: Implement**

Append to `src/confluence/sync.ts`:

```typescript
import { mkdir } from "node:fs/promises";
import { atomicWrite } from "../lib/atomicWrite.ts";

export interface SyncDeps {
  client: ConfluenceClient;
  label: string;
  vaultPath: string;
  subdir: string;
  now?: () => Date;
}

export interface SyncResult {
  written: string[];
  skipped: string[];
  deleted: string[];
}

export async function runSync(deps: SyncDeps): Promise<SyncResult> {
  const localDir = join(deps.vaultPath, deps.subdir);
  await mkdir(localDir, { recursive: true });

  const remote = await deps.client.searchByLabel(deps.label);
  const local = await readLocalIndex(localDir);

  const written: string[] = [];
  const skipped: string[] = [];
  const deleted: string[] = [];

  for (const page of remote) {
    const filename = `${page.id}.md`;
    const existing = local.get(page.id);
    if (existing && existing.version === page.version.number) {
      skipped.push(filename);
      continue;
    }
    const md = renderNote(page, { now: deps.now });
    await atomicWrite(join(localDir, filename), md);
    written.push(filename);
  }

  return { written, skipped, deleted };
}
```

**Step 4: Run tests**

Run: `bun test test/confluence-sync.test.ts -t "write/skip"`
Expected: all 3 pass.

**Step 5: Commit**

```bash
git add src/confluence/sync.ts test/confluence-sync.test.ts
git commit -m "feat(confluence): runSync writes new and version-bumped pages"
```

---

## Task 10: `runSync` — delete path

**Files:**
- Modify: `src/confluence/sync.ts`
- Test: `test/confluence-sync.test.ts`

**Step 1: Add failing tests**

Append to `test/confluence-sync.test.ts`:

```typescript
import { unlink, writeFile, readdir } from "node:fs/promises";

describe("runSync — delete", () => {
  it("deletes local files whose page id is no longer in the remote set", async () => {
    await withTempDir(async (dir) => {
      await runSync({
        client: fakeClient([page("1", 1), page("2", 1)]),
        label: "x",
        vaultPath: dir,
        subdir: "confluence",
      });
      const result = await runSync({
        client: fakeClient([page("1", 1)]),
        label: "x",
        vaultPath: dir,
        subdir: "confluence",
      });
      expect(result.deleted).toEqual(["2.md"]);
      const left = await readdir(join(dir, "confluence"));
      expect(left.sort()).toEqual(["1.md"]);
    });
  });

  it("preserves files without confluence_page_id frontmatter", async () => {
    await withTempDir(async (dir) => {
      const sub = join(dir, "confluence");
      await mkdir(sub, { recursive: true });
      await writeFile(join(sub, "human.md"), "# Hand-authored\n\nbody");
      const result = await runSync({
        client: fakeClient([]),
        label: "x",
        vaultPath: dir,
        subdir: "confluence",
      });
      expect(result.deleted).toEqual([]);
      const left = await readdir(sub);
      expect(left).toEqual(["human.md"]);
    });
  });
});
```

**Step 2: Run to verify failure**

Run: `bun test test/confluence-sync.test.ts -t "delete"`
Expected: fail (deletion not implemented).

**Step 3: Extend `runSync`**

In `src/confluence/sync.ts`, add a `node:fs/promises` import for `unlink`, then before `return { ... }` in `runSync`:

```typescript
const remoteIds = new Set(remote.map((p) => p.id));
for (const [id, meta] of local) {
  if (!remoteIds.has(id)) {
    await unlink(meta.absolutePath);
    deleted.push(`${id}.md`);
  }
}
```

**Step 4: Run tests**

Run: `bun test test/confluence-sync.test.ts -t "delete"`
Expected: both pass.

**Step 5: Run the full suite to confirm no regression**

Run: `bun test`
Expected: all green.

**Step 6: Commit**

```bash
git add src/confluence/sync.ts test/confluence-sync.test.ts
git commit -m "feat(confluence): runSync deletes pages no longer in label set"
```

---

## Task 11: `runSync` — failure isolation per page

**Files:**
- Modify: `src/confluence/sync.ts`
- Test: `test/confluence-sync.test.ts`

**Step 1: Add failing test**

Append to `test/confluence-sync.test.ts`:

```typescript
describe("runSync — failure isolation", () => {
  it("continues if one page's render throws and reports the failure", async () => {
    await withTempDir(async (dir) => {
      // Inject a page whose body conversion will throw via a malformed shape.
      const broken: ConfluencePage = {
        ...page("BROKEN", 1),
        // @ts-expect-error — intentional shape break to simulate runtime failure
        body: null,
      };
      const result = await runSync({
        client: fakeClient([page("1", 1), broken, page("2", 1)]),
        label: "x",
        vaultPath: dir,
        subdir: "confluence",
      });
      expect(result.written.sort()).toEqual(["1.md", "2.md"]);
      expect(result.failed).toEqual(["BROKEN"]);

      const left = await readdir(join(dir, "confluence"));
      // No leftover .tmp files
      expect(left.every((f) => !f.endsWith(".tmp"))).toBe(true);
    });
  });
});
```

**Step 2: Run to verify failure**

Run: `bun test test/confluence-sync.test.ts -t "failure isolation"`
Expected: fail (no `failed` field on result; rethrows).

**Step 3: Implement**

In `src/confluence/sync.ts`:

1. Extend `SyncResult`:

```typescript
export interface SyncResult {
  written: string[];
  skipped: string[];
  deleted: string[];
  failed: string[];   // page ids that threw during fetch/convert/write
}
```

2. Initialise `const failed: string[] = [];` near the other arrays.

3. Wrap the per-page body of the `for (const page of remote)` loop in a try/catch:

```typescript
try {
  // existing skip/write logic
} catch (err) {
  failed.push(page.id);
  // Best-effort tmp cleanup; ignore errors.
  try {
    await unlink(join(localDir, `${page.id}.md.tmp`));
  } catch {
    /* no-op */
  }
}
```

4. Return `{ written, skipped, deleted, failed }`.

5. The earlier write/skip tests still expect a `result` shape that does not assert `failed`. They use `expect(...).toEqual(...)` on individual fields, so they remain green. Verify in step 4.

**Step 4: Run tests**

Run: `bun test test/confluence-sync.test.ts`
Expected: all green (existing tests + new failure-isolation test).

**Step 5: Commit**

```bash
git add src/confluence/sync.ts test/confluence-sync.test.ts
git commit -m "feat(confluence): isolate per-page failures in runSync"
```

---

## Task 12: Scheduler wrapper around `Bun.cron`

**Files:**
- Create: `src/confluence/scheduler.ts`

There is no test for this file (per design §12 "No new test for scheduler.ts"). The scheduler is a thin wrapper; correctness is verified by manual smoke in Task 14.

**Step 1: Verify the `Bun.cron` shape against the installed Bun**

Use the LSP tool to inspect `Bun.cron` in `node_modules/bun-types`. Confirm:
- The callback overload accepts `(schedule: string, callback: () => void | Promise<void>)`.
- The return value has a `stop()` method (or equivalent — name may differ).

If the LSP shows a different shape, adapt the snippet below before proceeding. Do not guess — this is exactly the kind of SDK drift that bit commit `6c87e3d`.

**Step 2: Implement**

Create `src/confluence/scheduler.ts`:

```typescript
import { log } from "../lib/log.ts";
import { runSync, type SyncDeps } from "./sync.ts";

export interface SchedulerDeps {
  schedule: string;
  syncDeps: SyncDeps;
}

export interface ConfluenceScheduler {
  /** Triggers one immediate sync. Used at startup and useful for tests/smoke. */
  runOnce(): Promise<void>;
  stop(): Promise<void>;
}

export function startConfluenceScheduler(deps: SchedulerDeps): ConfluenceScheduler {
  const tick = async () => {
    try {
      const result = await runSync(deps.syncDeps);
      log.info(
        {
          label: deps.syncDeps.label,
          written: result.written.length,
          skipped: result.skipped.length,
          deleted: result.deleted.length,
          failed: result.failed.length,
        },
        "confluence sync ok",
      );
    } catch (err) {
      log.error({ err, label: deps.syncDeps.label }, "confluence sync failed");
    }
  };

  // Adapt the next two lines to whatever the LSP shows for Bun.cron's actual API.
  // The shape below assumes Bun.cron returns an object with a stop() method.
  const job = (Bun as unknown as { cron: (s: string, cb: () => Promise<void>) => { stop: () => Promise<void> } }).cron(
    deps.schedule,
    tick,
  );

  return {
    runOnce: tick,
    stop: () => job.stop(),
  };
}
```

The cast through `unknown` is a deliberate signal to a future maintainer: "this is the SDK shape we couldn't lock down at LSP-resolution time". Replace it with the proper type once `bun-types` is at the version that ships `Bun.cron` typings.

**Step 3: Verify the typecheck**

Run: `bun run typecheck`
Expected: no errors.

**Step 4: Commit**

```bash
git add src/confluence/scheduler.ts
git commit -m "feat(confluence): scheduler wraps Bun.cron with logging"
```

---

## Task 13: Wire the scheduler into `server.ts`

**Files:**
- Modify: `src/server.ts`

**Step 1: Read current shape**

Run: `bun run -- cat src/server.ts` or open it in your editor. Find the section that calls `startVaultWatcher`.

**Step 2: Implement**

Add imports near the top:

```typescript
import { createConfluenceClient } from "./confluence/client.ts";
import { startConfluenceScheduler, type ConfluenceScheduler } from "./confluence/scheduler.ts";
```

After the vault watcher is started, before the HTTP server starts listening:

```typescript
let confluence: ConfluenceScheduler | undefined;
if (cfg.CONFLUENCE_BASE_URL && cfg.CONFLUENCE_PAT) {
  const client = createConfluenceClient({
    baseUrl: cfg.CONFLUENCE_BASE_URL,
    pat: cfg.CONFLUENCE_PAT,
  });
  confluence = startConfluenceScheduler({
    schedule: cfg.CONFLUENCE_SYNC_CRON,
    syncDeps: {
      client,
      label: cfg.CONFLUENCE_LABEL,
      vaultPath: cfg.VAULT_PATH,
      subdir: cfg.CONFLUENCE_VAULT_SUBDIR,
    },
  });
  // Eager initial sync so the bot has fresh content before accepting webhooks.
  // Errors are logged inside runOnce(); do not block startup on them.
  void confluence.runOnce();
  log.info({ schedule: cfg.CONFLUENCE_SYNC_CRON }, "confluence scheduler started");
}
```

If `server.ts` registers a shutdown hook for the vault watcher, add a parallel `await confluence?.stop();` next to it. Otherwise leave shutdown handling alone — the bot is restart-tolerant.

**Step 3: Verify the typecheck and full test suite**

Run: `bun run typecheck && bun test`
Expected: clean typecheck, all tests pass.

**Step 4: Commit**

```bash
git add src/server.ts
git commit -m "feat(confluence): start scheduler from server.ts when configured"
```

---

## Task 14: README + `.env.example`

**Files:**
- Modify: `README.md`
- Modify: `.env.example`

**Step 1: Update `.env.example`**

Append to `.env.example`:

```
# Confluence sync (optional). Set BOTH BASE_URL and PAT to enable.
# CONFLUENCE_BASE_URL=https://confluence.foo.com
# CONFLUENCE_PAT=your-personal-access-token
# CONFLUENCE_LABEL=bot-kb
# CONFLUENCE_SYNC_CRON=0 */6 * * *
# CONFLUENCE_VAULT_SUBDIR=confluence
```

**Step 2: Update `README.md`**

After the existing "Knowledge-base search" section, add:

````markdown
### Confluence sync (optional)

The bot can also pull a curated set of pages from a self-hosted Confluence
(Server / Data Center) into the vault automatically. Pages are selected
by **label** — anyone with edit rights on a page can put it in scope by
adding the configured label.

Setup:

1. In Confluence, click the label icon at the bottom of each page you want
   the bot to read and add the label `bot-kb` (or whatever you set
   `CONFLUENCE_LABEL` to).
2. Generate a Personal Access Token: Profile → Personal Access Tokens →
   Create. Read access is sufficient.
3. Set `CONFLUENCE_BASE_URL` and `CONFLUENCE_PAT` in `.env`. The integration
   activates on next start.

Synced pages land under `<VAULT_PATH>/confluence/<page-id>.md`. The
filename is the Confluence page id (immutable across renames); the
human-readable title lives in frontmatter and drives the catalog the
LLM browses. The wiki layer treats them like any other note.

Sync runs on the cron expression in `CONFLUENCE_SYNC_CRON` (default every
6 hours) and once at startup. Adding/removing the label, or editing a
page in Confluence, is reflected in the vault on the next sync.
````

**Step 3: Verify the docs render**

Open `README.md` in a markdown previewer (any tool, including VS Code's
preview). Confirm the new section appears and the code-fences are intact.

**Step 4: Commit**

```bash
git add README.md .env.example
git commit -m "docs: document optional Confluence sync"
```

---

## Task 15: Manual smoke test (no commit)

This task validates against a real Confluence and is not automatable from
the plan. Skip it if you don't have access — but flag in the PR that it
wasn't done.

**Step 1: Set up `.env`**

In a scratch `.env`, point at your real Confluence with a PAT that has
read access. Pick a `CONFLUENCE_VAULT_SUBDIR` that doesn't collide with
existing vault content, or use a throwaway `VAULT_PATH`.

**Step 2: Tag two test pages**

In Confluence, label two short pages with `bot-kb` (or your chosen label).

**Step 3: Run the bot**

Run: `bun run dev`
Expected log lines (within ~2s of startup):
- `vault loaded`
- `confluence scheduler started`
- `confluence sync ok` with `written: 2, skipped: 0, deleted: 0, failed: 0`

**Step 4: Verify the files**

Confirm `<VAULT_PATH>/<CONFLUENCE_VAULT_SUBDIR>/<page-id-A>.md` and
`<page-id-B>.md` exist. Open one — frontmatter has all eight fields, body
is sensible markdown.

**Step 5: Verify idempotency**

Stop the bot. Restart. Expected next log line: `written: 0, skipped: 2`.

**Step 6: Verify deletion**

Remove the label from one page. Restart. Expected: `written: 0, skipped: 1, deleted: 1`. The corresponding `.md` file is gone from the vault.

**Step 7: Verify the LLM sees the synced notes**

Open a test issue on a dev GitLab project asking about something only
covered in one of the synced Confluence pages. Confirm in `BOT_DRY_RUN=true`
that the bot's draft reply cites a path under `confluence/`.

If any of these checks fail, debug from the logs before claiming the
feature done.

---

## Out of scope (for follow-up plans, not this one)

- Webhook trigger (`POST /confluence/webhook` calling `syncOnePage(id)` /
  `forgetOnePage(id)`). Documented in design §13.
- Attachment download.
- Custom Turndown rules for Confluence-specific macros (info/warning
  panels, status badges, ToC). Add as concrete failures show up.
- Multi-label or multi-space support.

Each is mechanical to add on top of the foundation this plan builds.

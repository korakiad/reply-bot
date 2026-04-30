# Wiki Browse-then-Read Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace the semantic `search_wiki(query)` tool with a two-tool browse-then-read surface (`list_wiki_index()` + `read_wiki_note(path)`), and remove the `@huggingface/transformers` embedding stack entirely.

**Architecture:** The new `WikiIndex` is a snapshot-immutable in-memory object with two pure methods. Catalog markdown is pre-rendered at construction time. A note named `index.md` at the vault root, if present, becomes the catalog verbatim (Karpathy-pure mode). The Copilot SDK orchestrator registers the two new tools instead of `search_wiki`. See `docs/plans/2026-04-30-wiki-browse-then-read-design.md` for full design rationale and concurrency rules (§12.1).

**Tech Stack:** Bun, TypeScript, `@github/copilot-sdk`, `gray-matter`, `chokidar`, `zod`, `bun:test`.

**Important transition note for the implementer:** Between **Task 1 and Task 5** the `tsc` typecheck will fail because `bot/tools/searchWiki.ts` still references the old `WikiIndex.search` method. This is expected. `bun test` continues to work throughout because Bun does not require `tsc` to pass before running tests. Task 9 verifies typecheck passes again.

---

### Task 1: Refactor the wiki layer

Rewrite `src/wiki/index.ts` from a semantic-search index into a snapshot-immutable browse-and-read index. Update tests and the watcher in the same commit. Drop the `@huggingface/transformers` import.

**Files:**
- Modify: `src/wiki/index.ts` (rewrite)
- Modify: `test/wiki-index.test.ts` (rewrite)
- Modify: `src/wiki/watcher.ts` (drop `await` on the now-sync `createWikiIndex`)

**Step 1: Replace `test/wiki-index.test.ts` with new tests**

```typescript
import { describe, expect, it } from "bun:test";
import { createWikiIndex } from "../src/wiki/index.ts";
import type { Note } from "../src/wiki/loader.ts";

function note(partial: Partial<Note> & Pick<Note, "relativePath">): Note {
  const filename = partial.relativePath.split("/").pop()!.replace(/\.md$/, "");
  return {
    path: partial.path ?? `/v/${partial.relativePath}`,
    relativePath: partial.relativePath,
    title: partial.title ?? filename,
    frontmatter: partial.frontmatter ?? {},
    body: partial.body ?? "",
  };
}

describe("WikiIndex.listIndex (auto-generated catalog)", () => {
  it("renders header with note count", () => {
    const idx = createWikiIndex([note({ relativePath: "auth/sso.md" })]);
    const out = idx.listIndex();
    expect(out).toContain("# Wiki index");
    expect(out).toContain("_1 notes, auto-generated_");
  });

  it("groups notes by frontmatter.tags[0]", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "auth/sso.md",
        frontmatter: { title: "SSO setup", tags: ["auth"] },
        body: "Keycloak details.",
      }),
    ]);
    const out = idx.listIndex();
    expect(out).toContain("## auth");
    expect(out).toMatch(/`auth\/sso\.md` — SSO setup — Keycloak details\./);
  });

  it("falls back to top-level folder when no tags", () => {
    const idx = createWikiIndex([
      note({ relativePath: "db/migrations.md", body: "x" }),
    ]);
    expect(idx.listIndex()).toContain("## db");
  });

  it("uses '(untagged)' for root-level files with no tags", () => {
    const idx = createWikiIndex([
      note({ relativePath: "root-note.md", body: "x" }),
    ]);
    expect(idx.listIndex()).toContain("## (untagged)");
    expect(idx.listIndex()).toContain("`root-note.md`");
  });

  it("falls back to first H1 for title when frontmatter.title is missing", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "db/migrations.md",
        frontmatter: {},
        body: "# Database migrations\n\nAll migrations must be reversible.",
      }),
    ]);
    expect(idx.listIndex()).toMatch(/Database migrations/);
  });

  it("falls back to filename when no frontmatter.title and no H1", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "misc/notes.md",
        frontmatter: {},
        body: "Just some text.",
      }),
    ]);
    expect(idx.listIndex()).toContain("`misc/notes.md` — notes — Just some text.");
  });

  it("uses frontmatter.description as summary when present", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "x.md",
        frontmatter: { description: "Two-line crisp description." },
        body: "# Other body\n\nIgnore me.",
      }),
    ]);
    expect(idx.listIndex()).toContain("Two-line crisp description.");
  });

  it("derives summary from first non-blank, non-heading body line", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "x.md",
        frontmatter: {},
        body: "# Heading\n\nThe useful summary line.\n\n## Subsection",
      }),
    ]);
    expect(idx.listIndex()).toContain("The useful summary line.");
  });

  it("truncates summary at 80 chars with ellipsis", () => {
    const long = "A".repeat(120);
    const idx = createWikiIndex([note({ relativePath: "x.md", body: long })]);
    const out = idx.listIndex();
    expect(out).toContain(`${"A".repeat(80)}…`);
    expect(out).not.toContain("A".repeat(81));
  });

  it("orders groups alphabetically with '(untagged)' last", () => {
    const idx = createWikiIndex([
      note({ relativePath: "z.md", body: "" }),
      note({
        relativePath: "auth/a.md",
        body: "",
        frontmatter: { tags: ["auth"] },
      }),
      note({
        relativePath: "billing/x.md",
        body: "",
        frontmatter: { tags: ["billing"] },
      }),
    ]);
    const out = idx.listIndex();
    const authIdx = out.indexOf("## auth");
    const billingIdx = out.indexOf("## billing");
    const untaggedIdx = out.indexOf("## (untagged)");
    expect(authIdx).toBeGreaterThan(0);
    expect(billingIdx).toBeGreaterThan(authIdx);
    expect(untaggedIdx).toBeGreaterThan(billingIdx);
  });

  it("orders rows alphabetically by relativePath within a group", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "auth/b.md",
        body: "",
        frontmatter: { tags: ["auth"] },
      }),
      note({
        relativePath: "auth/a.md",
        body: "",
        frontmatter: { tags: ["auth"] },
      }),
    ]);
    const out = idx.listIndex();
    expect(out.indexOf("`auth/a.md`")).toBeLessThan(out.indexOf("`auth/b.md`"));
  });

  it("renders header-only catalog when no notes", () => {
    const idx = createWikiIndex([]);
    const out = idx.listIndex();
    expect(out).toContain("_0 notes, auto-generated_");
    expect(out).not.toContain("## ");
  });
});

describe("WikiIndex.readNote", () => {
  it("returns the full body for an existing path", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "auth/sso.md",
        body: "# SSO\n\nKeycloak realm `acme-corp`.\n\n## Endpoints\n- foo",
      }),
    ]);
    const body = idx.readNote("auth/sso.md");
    expect(body).toContain("Keycloak realm `acme-corp`");
    expect(body).toContain("## Endpoints");
  });

  it("returns null for an unknown path", () => {
    const idx = createWikiIndex([note({ relativePath: "auth/sso.md" })]);
    expect(idx.readNote("does/not/exist.md")).toBeNull();
  });

  it("matches exact path (case-sensitive, no fuzzy)", () => {
    const idx = createWikiIndex([
      note({ relativePath: "auth/sso.md", body: "x" }),
    ]);
    expect(idx.readNote("AUTH/SSO.MD")).toBeNull();
    expect(idx.readNote("sso.md")).toBeNull();
  });
});

describe("WikiIndex hand-curated index.md override", () => {
  it("returns the body of a note named 'index.md' verbatim", () => {
    const handCurated = "# My Hand-Curated Index\n\n- foo\n- bar";
    const idx = createWikiIndex([
      note({ relativePath: "index.md", body: handCurated }),
      note({ relativePath: "auth/sso.md", body: "should not appear" }),
    ]);
    expect(idx.listIndex()).toBe(handCurated);
  });

  it("readNote('index.md') still works when override is present", () => {
    const handCurated = "# Curated\n\n- a";
    const idx = createWikiIndex([
      note({ relativePath: "index.md", body: handCurated }),
    ]);
    expect(idx.readNote("index.md")).toBe(handCurated);
  });

  it("auto-generates when no 'index.md' note is present", () => {
    const idx = createWikiIndex([
      note({ relativePath: "auth/sso.md", body: "x" }),
    ]);
    expect(idx.listIndex()).toContain("_1 notes, auto-generated_");
  });
});

describe("WikiIndex snapshot immutability", () => {
  it("freezes the returned object", () => {
    const idx = createWikiIndex([note({ relativePath: "x.md" })]);
    expect(Object.isFrozen(idx)).toBe(true);
  });
});
```

**Step 2: Run the new tests to confirm they fail**

Run: `bun test test/wiki-index.test.ts`

Expected: a compile or runtime error such as `idx.listIndex is not a function`, or a TypeScript error reporting that `WikiIndex` does not have a `listIndex` method. The number of failing tests is what matters; any "not a function" / unknown method error counts as RED.

**Step 3: Replace `src/wiki/index.ts` with the browse-then-read implementation**

```typescript
// Browse-then-read wiki layer. Snapshot-immutable: every public method is a
// pure function over the snapshot built at construction time. Safe to share
// across concurrent callers (parent agent + sub-agents). See
// docs/plans/2026-04-30-wiki-browse-then-read-design.md §12.1.

import type { Note } from "./loader.ts";

const SUMMARY_MAX_CHARS = 80;
const HAND_CURATED_INDEX = "index.md";

export interface WikiIndex {
  readonly notes: readonly Note[];
  readonly catalog: string;
  readonly bodies: ReadonlyMap<string, string>;
  listIndex(): string;
  readNote(path: string): string | null;
}

export function createWikiIndex(notes: readonly Note[]): WikiIndex {
  const bodies = new Map<string, string>();
  for (const n of notes) bodies.set(n.relativePath, n.body);
  const override = notes.find((n) => n.relativePath === HAND_CURATED_INDEX);
  const catalog = override ? override.body : renderCatalog(notes);
  const frozenNotes = Object.freeze([...notes]);
  return Object.freeze({
    notes: frozenNotes,
    catalog,
    bodies,
    listIndex: () => catalog,
    readNote: (path: string) => bodies.get(path) ?? null,
  });
}

function renderCatalog(notes: readonly Note[]): string {
  const header = `# Wiki index\n\n_${notes.length} notes, auto-generated_`;
  if (notes.length === 0) return header;

  const rows = notes.map((n) => ({
    group: deriveGroup(n),
    relativePath: n.relativePath,
    line: `- \`${n.relativePath}\` — ${deriveTitle(n)} — ${deriveSummary(n)}`,
  }));

  const groups = Array.from(new Set(rows.map((r) => r.group))).sort((a, b) => {
    if (a === "(untagged)") return 1;
    if (b === "(untagged)") return -1;
    return a.localeCompare(b);
  });

  const sections = groups.map((group) => {
    const groupRows = rows
      .filter((r) => r.group === group)
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      .map((r) => r.line)
      .join("\n");
    return `## ${group}\n${groupRows}`;
  });

  return `${header}\n\n${sections.join("\n\n")}`;
}

function deriveGroup(note: Note): string {
  const tags = note.frontmatter?.tags;
  if (typeof tags === "string" && tags.length > 0) return tags;
  if (Array.isArray(tags) && typeof tags[0] === "string" && tags[0].length > 0) {
    return tags[0];
  }
  const segments = note.relativePath.split("/");
  if (segments.length > 1 && segments[0]!.length > 0) return segments[0]!;
  return "(untagged)";
}

function deriveTitle(note: Note): string {
  const fmTitle = note.frontmatter?.title;
  if (typeof fmTitle === "string" && fmTitle.length > 0) return fmTitle;
  const h1 = extractFirstH1(note.body);
  if (h1) return h1;
  const filename = note.relativePath.split("/").pop() ?? note.relativePath;
  return filename.replace(/\.md$/i, "");
}

function deriveSummary(note: Note): string {
  const fmDesc = note.frontmatter?.description;
  if (typeof fmDesc === "string" && fmDesc.length > 0) {
    return truncate(fmDesc, SUMMARY_MAX_CHARS);
  }
  for (const raw of note.body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (line.startsWith("#")) continue;
    return truncate(line, SUMMARY_MAX_CHARS);
  }
  return "";
}

function extractFirstH1(body: string): string | null {
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const m = line.match(/^#\s+(.+)$/);
    if (m) return m[1]!.trim();
    return null; // first non-blank line wasn't an H1; give up
  }
  return null;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
```

**Step 4: Update `src/wiki/watcher.ts` to drop the now-unnecessary `await`**

Edit lines 12-13 and 22-23 of `src/wiki/watcher.ts`:

```typescript
// Replace:
//   let index = await createWikiIndex(notes);
// With:
let index = createWikiIndex(notes);
```

```typescript
// Replace (inside scheduleRebuild):
//   index = await createWikiIndex(notes);
// With:
index = createWikiIndex(notes);
```

**Step 5: Run the wiki tests to confirm they pass**

Run: `bun test test/wiki-index.test.ts test/wiki-loader.test.ts`

Expected: all pass.

**Step 6: Run the full test suite to confirm only the soon-to-be-deleted searchWiki tests fail**

Run: `bun test`

Expected: `wiki-index`, `wiki-loader`, `config`, `dedup`, `filters`, `verify`, `queue`, `webhook-route`, `gitlab-client`, `prompts`, `orchestrator` all pass. `searchWiki` test fails (the legacy `WikiIndex.search` is gone). This is expected — Task 5 deletes that test.

**Step 7: Commit**

```bash
git add src/wiki/index.ts src/wiki/watcher.ts test/wiki-index.test.ts
git commit -m "$(cat <<'EOF'
refactor(wiki): replace semantic search with browse-then-read index

Rewrites WikiIndex into a snapshot-immutable in-memory object exposing
listIndex() (full markdown catalog) and readNote(path) (full body lookup).
The 22MB ONNX embedding model and @huggingface/transformers usage are
removed from this layer; the dep itself is dropped in a later task.

Hand-curated 'index.md' at the vault root, if present, is served as the
catalog verbatim (Karpathy-pure mode). Otherwise the catalog is built
from each note's frontmatter tags/title/description and body fallbacks.

The in-process watcher rebuild path (chokidar) becomes synchronous —
no model inference on file change. Concurrency rules per design §12.1.
EOF
)"
```

---

### Task 2: Add `list_wiki_index` tool

**Files:**
- Create: `src/bot/tools/listWikiIndex.ts`
- Create: `test/listWikiIndex.test.ts`

**Step 1: Write the failing test**

Create `test/listWikiIndex.test.ts`:

```typescript
import { describe, expect, it } from "bun:test";
import { listWikiIndexHandler } from "../src/bot/tools/listWikiIndex.ts";
import type { WikiIndex } from "../src/wiki/index.ts";

function fakeIndex(catalog: string): WikiIndex {
  return {
    notes: [],
    catalog,
    bodies: new Map(),
    listIndex: () => catalog,
    readNote: () => null,
  };
}

describe("listWikiIndexHandler", () => {
  it("returns the catalog string from the index", () => {
    const idx = fakeIndex("# Wiki index\n\n_3 notes, auto-generated_\n\n## auth\n- `auth/sso.md` — SSO — k");
    const out = listWikiIndexHandler({}, () => idx);
    expect(out).toContain("# Wiki index");
    expect(out).toContain("auth/sso.md");
  });
});
```

**Step 2: Run to verify it fails**

Run: `bun test test/listWikiIndex.test.ts`

Expected: FAIL — `Cannot find module '../src/bot/tools/listWikiIndex.ts'`.

**Step 3: Implement the tool**

Create `src/bot/tools/listWikiIndex.ts`:

```typescript
import { z } from "zod";
import { defineTool } from "@github/copilot-sdk";
import type { WikiIndex } from "../../wiki/index.ts";

export const listWikiIndexParameters = z.object({});

export type ListWikiIndexArgs = z.infer<typeof listWikiIndexParameters>;

export function listWikiIndexHandler(
  _args: ListWikiIndexArgs,
  getIndex: () => WikiIndex
): string {
  return getIndex().listIndex();
}

export function buildListWikiIndexTool(getIndex: () => WikiIndex) {
  return defineTool("list_wiki_index", {
    description:
      "List the entire internal wiki catalog (one line per note: path, title, " +
      "one-line summary). Call this FIRST when the question may be domain-specific. " +
      "Then pick relevant paths and call read_wiki_note for each. Do NOT use for " +
      "general programming questions.",
    parameters: listWikiIndexParameters,
    handler: (args: ListWikiIndexArgs) => listWikiIndexHandler(args, getIndex),
  } as never);
}
```

**Step 4: Run to verify it passes**

Run: `bun test test/listWikiIndex.test.ts`

Expected: PASS (1 test).

**Step 5: Commit**

```bash
git add src/bot/tools/listWikiIndex.ts test/listWikiIndex.test.ts
git commit -m "feat: add list_wiki_index tool"
```

---

### Task 3: Add `read_wiki_note` tool

**Files:**
- Create: `src/bot/tools/readWikiNote.ts`
- Create: `test/readWikiNote.test.ts`

**Step 1: Write the failing tests**

Create `test/readWikiNote.test.ts`:

```typescript
import { describe, expect, it } from "bun:test";
import { readWikiNoteHandler } from "../src/bot/tools/readWikiNote.ts";
import type { WikiIndex } from "../src/wiki/index.ts";

function fakeIndex(bodies: Record<string, string>): WikiIndex {
  return {
    notes: [],
    catalog: "",
    bodies: new Map(Object.entries(bodies)),
    listIndex: () => "",
    readNote: (path) => bodies[path] ?? null,
  };
}

describe("readWikiNoteHandler", () => {
  it("returns the body for an existing path", () => {
    const idx = fakeIndex({ "auth/sso.md": "# SSO\n\nKeycloak realm `acme-corp`." });
    const out = readWikiNoteHandler({ path: "auth/sso.md" }, () => idx);
    expect(out).toContain("Keycloak realm `acme-corp`");
  });

  it("returns a helpful error message for an unknown path", () => {
    const idx = fakeIndex({});
    const out = readWikiNoteHandler({ path: "missing.md" }, () => idx);
    expect(out).toContain("Note not found: missing.md");
    expect(out).toContain("list_wiki_index");
  });
});
```

**Step 2: Run to verify it fails**

Run: `bun test test/readWikiNote.test.ts`

Expected: FAIL — `Cannot find module '../src/bot/tools/readWikiNote.ts'`.

**Step 3: Implement the tool**

Create `src/bot/tools/readWikiNote.ts`:

```typescript
import { z } from "zod";
import { defineTool } from "@github/copilot-sdk";
import type { WikiIndex } from "../../wiki/index.ts";

export const readWikiNoteParameters = z.object({
  path: z
    .string()
    .min(1)
    .describe(
      "Exact relative path of the wiki note as listed in list_wiki_index (e.g. 'auth/sso.md')."
    ),
});

export type ReadWikiNoteArgs = z.infer<typeof readWikiNoteParameters>;

export function readWikiNoteHandler(
  args: ReadWikiNoteArgs,
  getIndex: () => WikiIndex
): string {
  const body = getIndex().readNote(args.path);
  if (body === null) {
    return `Note not found: ${args.path}. Use list_wiki_index() to see valid paths.`;
  }
  return body;
}

export function buildReadWikiNoteTool(getIndex: () => WikiIndex) {
  return defineTool("read_wiki_note", {
    description:
      "Read the full markdown body of one wiki note. The path must match exactly " +
      "as shown in list_wiki_index (e.g. 'auth/sso.md'). Returns the body or " +
      "an error message if the path is wrong.",
    parameters: readWikiNoteParameters,
    handler: (args: ReadWikiNoteArgs) => readWikiNoteHandler(args, getIndex),
  } as never);
}
```

**Step 4: Run to verify it passes**

Run: `bun test test/readWikiNote.test.ts`

Expected: PASS (2 tests).

**Step 5: Commit**

```bash
git add src/bot/tools/readWikiNote.ts test/readWikiNote.test.ts
git commit -m "feat: add read_wiki_note tool"
```

---

### Task 4: Switch orchestrator to the new tools

**Files:**
- Modify: `src/bot/orchestrator.ts:6` (drop `searchWiki` import; add new imports)
- Modify: `src/bot/orchestrator.ts:57` (replace `tools` array)
- Modify: `test/orchestrator.test.ts:19-21` (update `fakeIndex` shape)

**Step 1: Update the orchestrator test fakeIndex first (RED — fakeIndex no longer satisfies the new WikiIndex type, but tests should still pass after we update orchestrator)**

In `test/orchestrator.test.ts`, replace the existing `fakeIndex` helper (lines 19-21) with:

```typescript
function fakeIndex(): WikiIndex {
  return {
    notes: [],
    catalog: "",
    bodies: new Map(),
    listIndex: () => "",
    readNote: () => null,
  };
}
```

**Step 2: Run the orchestrator test — expect it to still pass at runtime (the LLM call is mocked; tools aren't actually invoked)**

Run: `bun test test/orchestrator.test.ts`

Expected: PASS — the fake copilot session never actually calls the tool handlers, so the only thing that needs to satisfy the type is the `getIndex` accessor, which it does.

**Step 3: Update the orchestrator imports and tool registration**

In `src/bot/orchestrator.ts`:

Replace line 6:
```typescript
import { buildSearchWikiTool } from "./tools/searchWiki.ts";
```
with:
```typescript
import { buildListWikiIndexTool } from "./tools/listWikiIndex.ts";
import { buildReadWikiNoteTool } from "./tools/readWikiNote.ts";
```

Replace line 57 (the `tools` array inside `createSession`):
```typescript
tools: [buildSearchWikiTool(opts.getIndex)],
```
with:
```typescript
tools: [
  buildListWikiIndexTool(opts.getIndex),
  buildReadWikiNoteTool(opts.getIndex),
],
```

**Step 4: Run orchestrator test again**

Run: `bun test test/orchestrator.test.ts`

Expected: PASS (2 tests).

**Step 5: Commit**

```bash
git add src/bot/orchestrator.ts test/orchestrator.test.ts
git commit -m "refactor(orchestrator): register list_wiki_index + read_wiki_note tools"
```

---

### Task 5: Delete the legacy `searchWiki` tool and its test

After Task 4 nothing imports `searchWiki.ts`, so deleting it should leave the build green.

**Files:**
- Delete: `src/bot/tools/searchWiki.ts`
- Delete: `test/searchWiki.test.ts`

**Step 1: Delete the files**

```bash
rm src/bot/tools/searchWiki.ts test/searchWiki.test.ts
```

**Step 2: Run the full test suite**

Run: `bun test`

Expected: all tests pass. No `searchWiki` test in the output.

**Step 3: Run typecheck — should now pass for the first time since Task 1**

Run: `bun run typecheck`

Expected: no errors.

**Step 4: Commit**

```bash
git add -A
git commit -m "refactor: delete legacy search_wiki tool and its test"
```

(`-A` here is safe because the only changes are the two deletions.)

---

### Task 6: Update the system prompt

**Files:**
- Modify: `src/bot/prompts.ts:5-22` (rewrite `buildSystemPrompt`)
- Modify: `test/prompts.test.ts:5-10` (update assertions)

**Step 1: Update the test first**

In `test/prompts.test.ts`, replace the first `it(...)` block:

```typescript
it("system prompt mentions both wiki tools and the cite-or-decline rule", () => {
  const sys = buildSystemPrompt({ botUsername: "wiki-bot" });
  expect(sys).toContain("list_wiki_index");
  expect(sys).toContain("read_wiki_note");
  expect(sys).not.toContain("search_wiki");
  expect(sys).toContain("cite");
  expect(sys.toLowerCase()).toContain("don't have enough");
});
```

**Step 2: Run the test — expect it to fail**

Run: `bun test test/prompts.test.ts`

Expected: FAIL — `Expected "list_wiki_index" to be included in <prompt that mentions search_wiki>`.

**Step 3: Update `buildSystemPrompt` in `src/bot/prompts.ts`**

Replace the body of `buildSystemPrompt` (lines 5-22):

```typescript
export function buildSystemPrompt({ botUsername }: SystemPromptInput): string {
  return `You are @${botUsername}, an automated GitLab issue-reply bot for an internal team.

You have two tools for the internal Obsidian wiki:
- list_wiki_index() — returns a markdown catalog of every note (path + title +
  one-line summary). Call this FIRST when the question may be domain-specific.
- read_wiki_note(path) — returns the full body of one note. Call this for
  notes that look relevant after browsing the index.

Use the wiki ONLY for questions about internal tools, internal processes,
project-specific conventions, or domain-specific decisions for THIS team.
Do NOT use it for general programming questions you can already answer well.

Rules:
- Cite the note path(s) you relied on (e.g. "see auth/sso.md").
- If you don't have enough information to answer confidently, say so plainly.
  Do NOT make things up.
- Keep replies under ~250 words unless the question genuinely needs more.
- Use markdown. Use code blocks for code.
- Be friendly but concise.`;
}
```

**Step 4: Run the test — expect pass**

Run: `bun test test/prompts.test.ts`

Expected: PASS (3 tests).

**Step 5: Commit**

```bash
git add src/bot/prompts.ts test/prompts.test.ts
git commit -m "feat(prompts): describe browse-then-read wiki surface in system prompt"
```

---

### Task 7: Drop the `@huggingface/transformers` dependency

**Files:**
- Modify: `package.json` (remove one line from `dependencies`)
- Modify: `bun.lock` (regenerated by `bun install`)

**Step 1: Edit `package.json`**

Remove this line from `dependencies` (currently line 14):

```json
"@huggingface/transformers": "^4.2.0",
```

**Step 2: Refresh the lockfile**

Run: `bun install`

Expected: bun reports the package is removed; `bun.lock` is updated.

**Step 3: Verify nothing else imports it**

Run: `bun run typecheck`

Expected: no errors. (If anything still imports `@huggingface/transformers`, this step will surface it.)

**Step 4: Run the full test suite**

Run: `bun test`

Expected: all pass; cold-start time noticeably faster (no ONNX init).

**Step 5: Commit**

```bash
git add package.json bun.lock
git commit -m "chore: drop @huggingface/transformers dependency"
```

---

### Task 8: Update README

**Files:**
- Modify: `README.md` (rewrite "Knowledge-base search" section and the first-launch checklist line about model download)

**Step 1: Rewrite the "Knowledge-base search" section**

Replace the existing section (lines 69-78) with:

```markdown
## Knowledge-base search

The bot exposes two tools to the LLM:

- `list_wiki_index()` — returns a markdown catalog of every note in the
  vault (path + title + one-line summary).
- `read_wiki_note(path)` — returns the full body of one note.

The LLM browses the catalog first, then reads only the notes relevant to
the question. This is the "browse-then-read" pattern from
https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f — at
this scale (≲200 notes), no embedding/BM25 layer is needed; the LLM
itself does the matching from the catalog.

If you maintain a hand-curated `index.md` at the vault root, the bot
serves that file's contents as the catalog instead of auto-generating
one. Otherwise the catalog is built automatically from each note's
frontmatter (`title`, `description`, `tags[0]`) and body fallbacks.

The bot only consults the wiki when the LLM judges the question
domain-specific. General programming questions are answered from the
model's own knowledge.
```

**Step 2: Update the first-launch checklist line about model download**

Replace lines 44-49 (the bullet starting "Expect 3–5 seconds of silence...") with:

```markdown
- The bot loads the vault into memory at startup. If you see no
  `vault loaded` log line within ~30s, check `VAULT_PATH` and your
  filesystem permissions.
```

**Step 3: Commit**

```bash
git add README.md
git commit -m "docs: update README for browse-then-read wiki layer"
```

---

### Task 9: Final smoke check

**Step 1: Run the full test suite**

Run: `bun test`

Expected: all tests pass. Note the run time — should be much faster than before (no model load).

**Step 2: Run typecheck**

Run: `bun run typecheck`

Expected: no errors.

**Step 3: Optional — boot the dev server briefly**

If you have a populated `.env` (with `BOT_DRY_RUN=true`):

Run: `bun run start`

Expected: log line `vault loaded` within <100ms (vs. the previous 3-5s). Hit Ctrl+C to stop.

**Step 4: No commit** — this is a verification-only step.

---

## Done

After Task 9, the diff against `main` should be roughly:

- `src/wiki/index.ts` — fully rewritten (~120 lines).
- `src/wiki/watcher.ts` — two `await` keywords removed.
- `src/bot/tools/listWikiIndex.ts` — new (~30 lines).
- `src/bot/tools/readWikiNote.ts` — new (~40 lines).
- `src/bot/tools/searchWiki.ts` — deleted.
- `src/bot/orchestrator.ts` — three lines around tool registration changed.
- `src/bot/prompts.ts` — `buildSystemPrompt` body rewritten.
- `test/wiki-index.test.ts` — fully rewritten (~180 lines).
- `test/listWikiIndex.test.ts` — new (~20 lines).
- `test/readWikiNote.test.ts` — new (~30 lines).
- `test/orchestrator.test.ts` — `fakeIndex` shape updated.
- `test/prompts.test.ts` — first `it(...)` block updated.
- `test/searchWiki.test.ts` — deleted.
- `package.json` — one dep removed.
- `bun.lock` — regenerated.
- `README.md` — two sections updated.
- `docs/plans/2026-04-30-wiki-browse-then-read-design.md` — already on main from prior commit.

Sub-agent orchestration (per design §12) is **not** implemented in this plan — the new tool surface is sub-agent-compatible by construction (stable names, small schemas, snapshot-immutable WikiIndex), so a follow-up workstream can add `customAgents: [...]` without revisiting any code in this PR.

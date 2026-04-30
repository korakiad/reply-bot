# Wiki Browse-then-Read — Design

**Date:** 2026-04-30
**Status:** Approved
**Owner:** buddykunzz@gmail.com
**Supersedes section:** "Knowledge layer" of `2026-04-29-gitlab-reply-bot-design.md`

## Goal

Replace the single `search_wiki(query)` tool (semantic, top-K with 320-char excerpts) with a **browse-then-read** tool surface inspired by Karpathy's "LLM Wiki" gist (https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f).

The LLM is the retrieval engine. Our wiki layer is dumb:

- `list_wiki_index()` — returns the entire catalog (one line per note: path + title + one-line summary).
- `read_wiki_note(path)` — returns the full body of one note.

The semantic embedding stack (`@huggingface/transformers`, ONNX MiniLM model, cosine similarity, excerpt window) is **removed**.

## Why

Karpathy's gist argues that at small scale (~100 sources, hundreds of pages), an `index.md`-style catalog is sufficient — the LLM picks relevance from the catalog itself, no embeddings needed. The current vault is fresh and targeted at ~100 notes, well within that range.

Concrete wins:

- LLM matching is richer than embedding similarity (handles paraphrase, multilingual, exact-term, synonym — all in one model pass).
- Cold-start drops from 3-5s to <100ms (no model download/init).
- Vault rebuild on file change drops from ~500ms-2s to <50ms (no batch re-embed).
- Drops 22MB of on-disk model cache and the `@huggingface/transformers` dep.
- Citations are exact paths copied from a catalog the tool itself produced — no excerpt-vs-cited-path mismatch.

When the vault grows past the catalog-size sweet spot (~300+ notes per Karpathy's hint), migration to a hybrid approach (semantic pre-filter + read drill-down) is mechanical: re-introduce embeddings inside `WikiIndex.listIndex(query?)` to rank/trim the catalog. The tool surface stays the same.

## Non-goals (this iteration)

- LLM-maintained wiki write-back (bot ingests resolved issues into vault).
- Append-only `log.md` chronological record.
- Lint operation (orphan detection, contradiction surfacing).
- Hybrid BM25 + vector + LLM rerank.
- Sub-agent implementation (the design must be sub-agent-compatible — see §12 — but no sub-agents ship in this iteration).

## 1. Architecture

| Layer | Change | Notes |
|---|---|---|
| `src/wiki/loader.ts` | unchanged | Already returns `Note[]` with frontmatter parsed. |
| `src/wiki/index.ts` | rewrite | New `WikiIndex` shape: `listIndex()`, `readNote(path)`. Drop embedding code. |
| `src/wiki/watcher.ts` | unchanged interface | Internal rebuild is faster but `VaultManager` API stays. |
| `src/bot/tools/searchWiki.ts` | **delete** | — |
| `src/bot/tools/listWikiIndex.ts` | **new** | Wraps `WikiIndex.listIndex()`. |
| `src/bot/tools/readWikiNote.ts` | **new** | Wraps `WikiIndex.readNote(path)`. |
| `src/bot/orchestrator.ts` | swap tool registration | Register the two new tools instead of `search_wiki`. |
| `src/bot/prompts.ts` | rewrite wiki section | Describe the two-tool surface. |
| `package.json` | drop `@huggingface/transformers` | Manual prune of `node_modules` after upgrade. |

## 2. Catalog format (auto-generated)

```markdown
# Wiki index

_<N> notes, auto-generated_

## <group>
- `<relativePath>` — <title> — <summary>

## (untagged)
- `<relativePath>` — <title> — <summary>
```

Field derivation:

- **Group:** `frontmatter.tags[0]` if present and non-empty. Else top-level folder name (`auth/sso.md` → `auth`). Else `"(untagged)"`.
- **Title:** `frontmatter.title` if present. Else first H1 heading text. Else filename without extension.
- **Summary:** `frontmatter.description` if present. Else first non-empty body line after the H1, trimmed to 80 characters with `…` suffix when truncated. Empty string if the body has no eligible line.

Group ordering: alphabetical, with `"(untagged)"` last. Within a group, alphabetical by `relativePath`.

### Hand-curated override

If a file `index.md` exists at the **vault root** (i.e. `<VAULT_PATH>/index.md`), `WikiIndex.listIndex()` returns that file's body verbatim instead of the auto-generated catalog. This is the Karpathy-pure mode: the human curates the table of contents, the bot just serves it.

The override file is also indexed normally — `read_wiki_note("index.md")` works as on any other note.

## 3. Tool signatures

```typescript
// src/bot/tools/listWikiIndex.ts
defineTool("list_wiki_index", {
  description:
    "List the entire internal wiki catalog (one line per note: path, title, " +
    "one-line summary). Call this FIRST when the question may be domain-specific. " +
    "Then pick relevant paths and call read_wiki_note for each.",
  parameters: z.object({}),
  handler: () => getIndex().listIndex(),
});

// src/bot/tools/readWikiNote.ts
defineTool("read_wiki_note", {
  description:
    "Read the full markdown body of one wiki note. The path must match exactly " +
    "as shown in list_wiki_index (e.g. 'auth/sso.md'). Returns the body, or " +
    "'Note not found: <path>. Use list_wiki_index() to see valid paths.' if " +
    "the path is wrong.",
  parameters: z.object({ path: z.string().min(1) }),
  handler: ({ path }) => {
    const body = getIndex().readNote(path);
    return body ?? `Note not found: ${path}. Use list_wiki_index() to see valid paths.`;
  },
});
```

`getIndex(): WikiIndex` is the same accessor pattern already used by `search_wiki`. The orchestrator passes `() => vaultManager.current()` so each tool call sees the latest snapshot.

## 4. System prompt (replace wiki section in `bot/prompts.ts`)

```
You have two tools for the internal wiki:
- list_wiki_index() — returns a markdown catalog of every note (path + title +
  one-line summary). Call this FIRST when the question may be domain-specific.
- read_wiki_note(path) — returns the full body of one note. Call this for
  notes that look relevant after browsing the index.

Use the wiki ONLY for questions about internal tools, processes, conventions,
or project-specific decisions for THIS team. Do NOT use it for general
programming questions you can already answer well.

Cite the note path(s) you relied on. If you don't have enough info, say so
plainly — do NOT make things up.
```

## 5. Data flow (per webhook event)

```
Issue arrives → orchestrator builds prompt → copilot session starts
   ↓
LLM judges domain-specificity from issue body
   ├─ general programming → answer directly, no tool calls
   └─ domain-specific
        ├─ list_wiki_index()              → ~5KB catalog markdown (in-memory)
        ├─ pick path(s) by reading catalog
        ├─ read_wiki_note("auth/sso.md")  → full body (Map.get)
        ├─ (optionally read more notes)
        └─ compose reply with citations
```

## 6. Error handling

| Failure | Behavior |
|---|---|
| `read_wiki_note(unknown_path)` | Returns `"Note not found: <path>. Use list_wiki_index() to see valid paths."` — LLM can retry or give up. |
| Vault unreadable at startup | Crash with clear error (unchanged from v1). |
| Vault file deleted at runtime | Watcher rebuilds catalog; subsequent stale reads return `"Note not found"`. |
| Malformed `index.md` override | Content is passed verbatim — LLMs tolerate noise. No validation. |
| Frontmatter missing on a note | Falls back: filename → first H1 for title; first body line for summary; folder for group. |
| Body has no H1 and no first line | Title = filename, summary = empty string. Catalog row still rendered. |

## 7. Performance

| Metric | Before (semantic) | After (browse-then-read) |
|---|---|---|
| Cold startup | 3-5s (download + init ONNX) | <100ms |
| Vault rebuild (100 notes) | ~500ms-2s (batch embed) | <50ms (re-render markdown) |
| Disk footprint | ~22MB model cache | 0 |
| Per-query round trips | 1 (top-5 with excerpts) | 2-3 (1 list + 1-2 reads) |
| Per-query payload to LLM | ~2KB (5 excerpts) | ~5KB catalog + ~1-3KB per body |
| Matching quality | semantic similarity only | LLM-native (paraphrase + exact + multilingual) |
| Concurrent-safety | single in-memory state | snapshot-immutable (see §12.1) |

## 8. Testing

- **`test/wiki-index.test.ts`** — replace existing semantic tests with:
  - `listIndex()` output shape (groups, alphabetical order, summary truncation, untagged bucket).
  - `readNote(path)` happy path returns full body.
  - `readNote(unknown)` returns `null`.
  - Hand-curated `index.md` override returns file content verbatim.
  - Frontmatter fallbacks: missing `title`, missing `description`, missing `tags`, body without H1.
- **`test/listWikiIndex.test.ts`** — new. Tool returns catalog string. Schema accepts `{}`.
- **`test/readWikiNote.test.ts`** — new. Tool returns body for valid path; returns the "not found" string for invalid path; rejects empty path via schema.
- **`test/orchestrator.test.ts`** — update mocked tool registrations: expect `list_wiki_index` and `read_wiki_note` instead of `search_wiki`.
- **`test/prompts.test.ts`** — update assertion: system prompt mentions both new tool names, does not mention `search_wiki`.
- **Delete `test/searchWiki.test.ts`**.

## 9. Removal list

Code to delete or replace:

- `@huggingface/transformers` from `package.json` dependencies.
- All of `EMBEDDING_MODEL`, `MIN_SIMILARITY`, `EXCERPT_CHARS`, `cosine`, `embedOne`, `embedMany`, `getExtractor`, `extractorPromise`, `buildExcerpt` from `src/wiki/index.ts`.
- The entire `src/bot/tools/searchWiki.ts` file.
- The entire `test/searchWiki.test.ts` file.
- README's "Knowledge-base search" section — rewrite to describe browse-then-read and remove the model-download note.
- README's first-launch checklist line about "3–5 seconds of silence on the very first boot" — no longer applicable.

`.env.example` and config schema have nothing embedding-specific, so no env changes.

## 10. Rollout

Single PR, single feature branch. The bot's external contract (webhook in, GitLab note out) is unchanged, so there is no compatibility shim to write. Suggested order:

1. New branch off `main`.
2. Rewrite `wiki/index.ts` to the new shape; update `wiki/watcher.ts` only if its types reference the old `search` method.
3. Add `bot/tools/listWikiIndex.ts` and `bot/tools/readWikiNote.ts`.
4. Update `bot/orchestrator.ts` tool registrations.
5. Rewrite system-prompt block in `bot/prompts.ts`.
6. Update tests as listed in §8.
7. Delete `bot/tools/searchWiki.ts`, `test/searchWiki.test.ts`.
8. Remove `@huggingface/transformers` from `package.json`; `bun install` to refresh lockfile.
9. Update README.
10. `bun test`; smoke-test in `BOT_DRY_RUN=true` against a dev project.

## 11. Out of scope (Karpathy ideas deferred)

- **`log.md` (append-only chronological record)** — useful once issue/decision history accumulates. Follow-up.
- **LLM-maintained wiki write-back** — high risk (bot writes to user's vault). Wait for retrieval to be stable and trusted.
- **Lint operation (orphan/contradiction detection)** — needs a larger vault to be worth the complexity.
- **Hybrid BM25 + vector + LLM rerank (`qmd`-style)** — Approach C from the brainstorm. Migration path documented in "Why" section above; trigger when vault size or LLM context pressure makes the flat catalog impractical (~300+ notes).

## 12. Sub-agent orchestration (forward-compatible)

A separate workstream will introduce sub-agent delegation via the Copilot SDK's `customAgents` feature. **This iteration does not ship sub-agents**, but the wiki tool surface designed here must not block that work.

The intended pattern (not implemented yet):

```typescript
session = await client.createSession({
  model: COPILOT_MODEL,
  tools: [listWikiIndexTool, readWikiNoteTool, ...],
  customAgents: [
    {
      name: "wiki-researcher",
      displayName: "Wiki Researcher",
      description: "Browses internal wiki and returns relevant findings",
      tools: ["list_wiki_index", "read_wiki_note"],   // scoped subset
      prompt:
        "You are a wiki research sub-agent. Browse the wiki via list_wiki_index, " +
        "then read the most relevant notes. Return a concise summary with cited " +
        "paths. Do not answer the user directly.",
    },
  ],
  onPermissionRequest: async () => ({ kind: "approved" }),
});
```

The parent agent stays responsible for posting to GitLab; the sub-agent (when introduced) handles "browse + summarize" inside an isolated context that does not consume the parent's LLM budget.

Design constraints this iteration must respect so the sub-agent workstream is unblocked:

- Tool names are **stable strings** (`"list_wiki_index"`, `"read_wiki_note"`) referenced by `customAgents[].tools`. No dynamic naming, no namespacing.
- Tool argument schemas are small and self-contained (`{}`, `{ path: string }`) — safe to send across the sub-agent boundary.
- Tool handlers have no side effects tied to parent context (no logging that depends on parent session id, no metric increments that assume one caller).
- WikiIndex must be safe to share across parent + sub-agent(s) running concurrently. See §12.1.

### 12.1 Concurrency rules for WikiIndex

In a sub-agent world, **one WikiIndex instance is shared by N concurrent LLM contexts** (parent + each sub-agent), all calling `listIndex()` / `readNote(path)` independently. JavaScript is single-threaded but tool handlers are `async`, so two calls can interleave at every `await`. The following rules ensure correctness without locks.

**Rule 1 — Snapshot is immutable.** No method mutates the instance after construction. The implementation keeps the catalog string and bodies `Map` as closure-private constants (not exposed as `readonly` fields on the interface), because `Object.freeze` does not deep-freeze a `Map`: a public `bodies: ReadonlyMap` would be a TS-only fiction the runtime could not enforce. Closing them over inside the constructor and exposing only the two methods makes immutability a runtime guarantee.

```typescript
export interface WikiIndex {
  listIndex(): string;                               // returns the captured catalog
  readNote(path: string): string | null;             // captured bodies.get(path) ?? null
}
```

**Rule 2 — Tool handlers are pure functions of the snapshot.** Single lookup, no `await` between reading two fields of the same snapshot. Forbidden:

```typescript
async readNote(path: string) {
  const i = this.notes.findIndex(n => n.relativePath === path);  // op 1
  await something();                                             // ← yield point
  return this.notes[i].body;                                     // op 2 — index now stale
}
```

Required:

```typescript
readNote(path: string): string | null {
  return this.bodies.get(path) ?? null;   // single atomic op
}
```

**Rule 3 — Rebuild swaps the whole instance, never mutates in place.** The watcher already follows this pattern; preserve it. In-flight calls holding a reference to the previous snapshot continue safely on the old (frozen) data; calls started after the swap pick up the new instance via `getIndex()`.

```typescript
// watcher.ts (preserve existing shape)
let index = await createWikiIndex(notes);   // instance A
// file change ↓
notes = await loadVault(rootDir);
index = await createWikiIndex(notes);       // instance B (A still referenced by in-flight calls)
```

**Rule 4 — WikiIndex does not know about "session", "request", or "caller".** No counters, no last-query cache, no read-history filtering, no rate limiting inside the index. If those are needed, implement at the orchestrator layer where the concept of a session exists.

Patterns explicitly forbidden inside `WikiIndex`:

- A `lastPath` / `lastBody` cache used to short-circuit `readNote`.
- A `readPaths: Set<string>` used to filter the catalog returned by `listIndex`.
- A lazy rebuild triggered from inside a handler (`if (this.notes.length === 0) await rebuild()`).
- A per-instance call counter or quota.

All four patterns produce wrong answers — sometimes silently — when parent and sub-agent share the index.

If these rules are followed, parent + N sub-agents can call any combination of `listIndex` / `readNote` concurrently with no synchronization, and unit tests can construct one snapshot and exercise it without mocks.

## 13. Implementation references

The implementer must not guess the Copilot SDK API from memory. The vendored copy at `.refs/copilot-sdk/` is the canonical source.

| To learn | Read |
|---|---|
| Custom-agent concept, lifecycle diagram, working examples | `.refs/copilot-sdk/docs/guides/custom-agents.md` |
| `CustomAgentConfig` interface | `.refs/copilot-sdk/nodejs/src/types.ts:558-589` |
| `SessionConfig.customAgents` field, MCP server hookup | `.refs/copilot-sdk/nodejs/src/types.ts:726` |
| Wire format for `customAgents` over the protocol | `.refs/copilot-sdk/nodejs/src/client.ts:569`, `:656` |
| Sub-agent lifecycle event types (`subagent.started/completed/failed/selected/deselected`) | `.refs/copilot-sdk/nodejs/src/generated/session-events.ts:1874-2014` |
| `defineTool` signature, session creation patterns | `.refs/copilot-sdk/nodejs/README.md`, `.refs/copilot-sdk/docs/getting-started.md` |
| Tool permission/approval flow, hooks | `.refs/copilot-sdk/docs/hooks/` |
| Working example with researcher + editor sub-agents | `.refs/copilot-sdk/docs/guides/custom-agents.md:33-59` |

Recommended workflow for the implementer agent:

1. Read `custom-agents.md` end-to-end before editing anything (mental model first).
2. Use the **LSP tool** to resolve the actual definitions of `CustomAgentConfig`, `SessionConfig`, `Tool`, and `defineTool` against the version of `@github/copilot-sdk` declared in `package.json`. Documentation can drift from generated types — trust the LSP, not the doc.
3. Cross-reference `.refs/copilot-sdk/nodejs/examples/basic-example.ts` and `samples/chat.ts` for what a real `createSession` call looks like end-to-end.
4. Note the prior art in commit `6c87e3d fix(orchestrator): correct systemMessage shape against SDK v0.1.32` — this team has been bitten by SDK type drift before. Pin the SDK version in `package.json`, and verify each new shape with the LSP before claiming done.
5. The `.refs/copilot-sdk/` tree contains Node, Python, Go, and .NET sources. Only the `nodejs/` subtree is authoritative for this project. Do not import patterns from `python/`, `go/`, or `dotnet/`.

# Confluence Sync — Design

**Date:** 2026-05-05
**Status:** Approved
**Owner:** buddykunzz@gmail.com
**Builds on:** `2026-04-30-wiki-browse-then-read-design.md`

## Goal

Pull a curated subset of pages from a self-hosted Atlassian Confluence
(Server / Data Center) instance into the bot's Obsidian vault as plain
markdown files, so that the existing browse-then-read wiki layer can serve
them with no awareness of where they came from. Curation is by Confluence
**label**, not by hand-maintained URL list.

Initial scope: 10–20 pages, refreshed every few hours via `Bun.cron`
in-process scheduling. A live webhook trigger is documented as the future
upgrade path but does not ship in this iteration.

## Why

Confluence is the team's authoritative source for some operational and
process knowledge. Today the bot can't reach it, so the human has to copy
content into the Obsidian vault by hand. That's brittle and stale.

Three design choices keep the integration cheap:

1. **Sync to disk, not query at runtime.** Confluence becomes a content
   source for plain `.md` files. The wiki layer (`WikiIndex`, the two
   tools, the system prompt) sees no difference between a Confluence-sourced
   note and an Obsidian-authored one. `WikiIndex` stays "dumb" per the
   browse-then-read design (§12.1 of `2026-04-30-wiki-browse-then-read-design.md`).
2. **Label-driven discovery.** Curation lives in Confluence — whoever owns a
   page tags it `bot-kb` (or whatever label the team picks) and it's in.
   No `confluence-pages.json` to keep in sync. This is the same spirit as
   Karpathy's "human curates the table of contents", just with Confluence
   labels playing the role of the catalog.
3. **In-process scheduling.** Bun ≥ 1.3.12 ships `Bun.cron(schedule, callback)`
   which auto-prevents overlap (next fire awaits the prior Promise). For
   a bot already running 24/7 to receive GitLab webhooks, adding a cron
   inside the same process is operationally cheaper than registering an
   OS-level scheduled task or spawning a separate worker.

At 10–20 pages we are nowhere near the Karpathy sweet-spot ceiling
(~300 notes). The catalog stays cheap to send to the LLM and the
reconciliation pass stays fast.

## Non-goals (this iteration)

- Whole-space mirroring. Only labelled pages sync.
- Confluence → bot **write-back**. Bot does not modify Confluence.
- Attachment download. Images, PDFs, embedded files are skipped.
- Macro fidelity. We render via `body.view` (Confluence's own HTML render)
  + Turndown. Macros that don't render to clean HTML degrade gracefully.
- Live webhook trigger. Documented for later (§13), not built.
- Per-page custom vault paths. Layout is auto-derived (§4).
- Multi-space / multi-label sync. Single label, single base URL.

## 1. Architecture

| Layer | Change | Notes |
|---|---|---|
| `src/wiki/loader.ts` | unchanged | Already walks `.md` recursively — picks up `confluence/` subdir for free. |
| `src/wiki/index.ts` | unchanged | Frontmatter `tags[0]` already drives the catalog "Group" header (§2 of prior design). Synced pages get `tags: [confluence]`. |
| `src/wiki/watcher.ts` | unchanged | Existing debounce (chokidar `awaitWriteFinish: 200ms` + `setTimeout 250ms`) absorbs sync write bursts. |
| `src/confluence/client.ts` | **new** | Thin wrapper over the DC REST API (search by label, fetch one page with rendered body). |
| `src/confluence/convert.ts` | **new** | HTML → markdown via Turndown, with a small post-processing pass. |
| `src/confluence/sync.ts` | **new** | Reconciliation: list label members, write/update/delete files atomically, return a result summary. |
| `src/confluence/scheduler.ts` | **new** | `Bun.cron(schedule, callback)` wrapper that calls `runSync()` and logs results. Started from `server.ts` after vault watcher. |
| `src/server.ts` | small edit | Start the scheduler after `startVaultWatcher`. |
| `src/config.ts` | add fields | Five new env vars (§9). |
| `package.json` | add deps | `turndown`. Bump `engines.bun` to `>=1.3.12` (or document required version in README). |

Loader, index, watcher: no behavioural change. The wiki layer continues to
serve all `.md` files under `VAULT_PATH` regardless of provenance.

## 2. Discovery — CQL label query

Confluence DC exposes search via:

```
GET /rest/api/content/search
    ?cql=label="<LABEL>"
    &expand=body.view,version,space
    &limit=50
```

We page through `_links.next` until exhausted. For 10–20 pages this is one
call; the loop is for safety.

`body.view` returns rendered HTML — Confluence has already expanded macros,
resolved cross-page links to `<a>` tags, and stripped the `<ac:*>` storage
format. This is the cleanest input to feed to Turndown. `body.export_view`
is similar but tuned for PDF/Word export and is unnecessary for markdown.

Auth: `Authorization: Bearer <PAT>`. PAT is created from
`<base>/plugins/personalaccesstokens/usertokens.action` (Profile → Personal
Access Tokens) and must have **read** scope on the spaces containing the
labelled pages.

## 3. Conversion — HTML → markdown

`turndown` is the de-facto HTML → markdown library on npm. It's small,
configurable, and produces output close to GitHub-flavored markdown.

Configuration:

```typescript
// src/confluence/convert.ts
import TurndownService from "turndown";

const turndown = new TurndownService({
  headingStyle: "atx",          // # H1 not underline-style
  codeBlockStyle: "fenced",     // ``` not 4-space-indent
  bulletListMarker: "-",
});

// Confluence often emits <span class="confluence-link"> wrappers and
// fully-qualified URLs even for same-space pages. Strip the wrappers
// and let Turndown's default <a> handling do the rest.
turndown.addRule("strip-confluence-link-spans", {
  filter: (node) =>
    node.nodeName === "SPAN" && node.classList?.contains("confluence-link"),
  replacement: (content) => content,
});

export function htmlToMarkdown(html: string): string {
  return turndown.turndown(html).trim() + "\n";
}
```

Quality is not perfect — Confluence info-panel macros, status badges, and
table-of-contents macros render to varying HTML and won't all map cleanly.
That's acceptable: the LLM tolerates noisy markdown, and we can add
custom Turndown rules in follow-ups when we see specific failures.

## 4. Vault layout

Synced pages live under `<VAULT_PATH>/<CONFLUENCE_VAULT_DIR>/` (default
`confluence/`). Filename is the **page id**, not a slugified title:

```
<VAULT_PATH>/
  auth/
    sso.md                     ← hand-authored Obsidian note
  confluence/
    1234567.md                 ← synced from Confluence page id 1234567
    1234890.md
    ...
```

### Why page id, not slug

| Strategy | Rename-safe? | Catalog readability | Idempotency |
|---|---|---|---|
| `<page-id>.md` | ✅ id is immutable | catalog uses frontmatter `title` — readable | trivial: id → path is a function |
| `<slugified-title>.md` | ❌ rename = orphan + new file | very readable in file tree | needs old-path tracking to clean up |
| `<page-id>-<slug>.md` | ❌ same as slug | readable | same problem |

Frontmatter `title` is what the catalog renderer (`wiki/index.ts:deriveTitle`)
displays to the LLM, so the opaque filename is invisible to the consumer.
The only place a human sees it is in the Obsidian file tree, which is an
acceptable cost for absolute rename-safety and reconciliation simplicity.

### Catalog grouping

`wiki/index.ts:deriveGroup` already promotes `frontmatter.tags[0]` to a
section header. By writing `tags: [confluence]` to every synced file,
they all land under a single `## confluence` heading in the catalog —
the LLM and a human reviewer can see at a glance which notes came from
Confluence.

## 5. Frontmatter shape

```yaml
---
# LLM-facing — used by wiki/index.ts to render catalog rows
title: "Auth SSO Setup"
description: "How we configure SAML SSO with the corporate IdP."
tags: [confluence]

# Citation-facing — body of read_wiki_note may reference this
source: "https://confluence.foo.com/display/ENG/Auth+SSO+Setup"

# Sync-facing — read by sync.ts only, invisible to LLM
confluence_page_id: "1234567"
confluence_version: 7
confluence_space_key: "ENG"
synced_at: "2026-05-05T10:00:00Z"
---
```

Mapping from Confluence response:

| Frontmatter field | Confluence field |
|---|---|
| `title` | `title` |
| `description` | first non-empty paragraph from rendered body, trimmed to 80 chars (same convention as `wiki/index.ts:deriveSummary`) |
| `tags` | always `[confluence]` |
| `source` | `_links.base + _links.webui` |
| `confluence_page_id` | `id` |
| `confluence_version` | `version.number` |
| `confluence_space_key` | `space.key` |
| `synced_at` | current UTC ISO string |

Only the first three are read by the existing wiki layer. The rest are
read **only** by `sync.ts` for idempotency and observability — they
travel along in the file because that's the simplest place to keep them.
The LLM never sees them in the catalog (only `title`/`description`/`tags[0]`
are surfaced) and only sees them as raw frontmatter inside `read_wiki_note`,
where they're tolerable noise.

## 6. Sync algorithm — reconciliation

```typescript
// src/confluence/sync.ts (sketch)
export async function runSync(deps: SyncDeps): Promise<SyncResult> {
  const remote = await deps.client.searchByLabel(deps.label);
  const localDir = path.join(deps.vaultPath, deps.subdir);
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
    const md = renderNote(page);
    await atomicWrite(path.join(localDir, filename), md);
    written.push(filename);
  }

  const remoteIds = new Set(remote.map((p) => p.id));
  for (const [id, meta] of local) {
    if (!remoteIds.has(id)) {
      await fs.unlink(meta.absolutePath);
      deleted.push(`${id}.md`);
    }
  }

  return { written, skipped, deleted };
}
```

`readLocalIndex(dir)` walks `dir/*.md`, parses frontmatter with
`gray-matter`, and returns `Map<page-id, { version, absolutePath }>`. Pages
without `confluence_page_id` in their frontmatter are ignored — that's how
we distinguish "synced" files from any other `.md` a human might drop into
`confluence/`.

`renderNote(page)` builds the YAML frontmatter (§5) + Turndown output (§3)
into one string.

Properties this gives us:

- **Idempotent** on `version`: a page whose Confluence version hasn't
  changed costs one HTTP call and zero disk writes.
- **Self-cleaning**: removing a label or deleting a Confluence page causes
  the local file to be deleted on the next sync. No manual prune.
- **Crash-safe**: if `runSync` aborts mid-loop, the next run picks up
  where the previous left off — every per-page write is independent and
  atomic.

## 7. Atomic write & race conditions

```typescript
async function atomicWrite(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, content, "utf-8");
  await fs.rename(tmp, filePath);   // POSIX atomic; NTFS atomic via MoveFileExW
}
```

### What this protects against

The naive `fs.writeFile(filePath, content)` opens with `O_TRUNC` then
writes — for a brief moment the file exists at zero bytes. A reader
hitting the file in that window sees an empty string.

### What is already mitigated by the existing watcher

The watcher uses chokidar `awaitWriteFinish: { stabilityThreshold: 200 }`,
which delays change events until file size has been stable for 200ms.
On top of that, `scheduleRebuild` debounces with `setTimeout 250ms`. So
a writer-then-watcher race in the existing system is small: chokidar
shouldn't fire mid-write, and even if it did, the watcher wouldn't
rebuild until 250ms after activity quieted.

### Why we still use atomic rename

- chokidar's `awaitWriteFinish` is **polling-based** and has known platform
  quirks. Atomic rename gives a POSIX-level guarantee independent of the
  file watcher.
- Reconciliation loops over up to 20 files; even with `awaitWriteFinish`,
  there's no reason to leave a correctness window open when the cost is
  one extra rename per file.
- Defense-in-depth has near-zero cost here. The simpler invariant —
  "consumers always see a complete file" — is worth holding to.

### Concurrent sync runs

`Bun.cron(schedule, callback)` only schedules the next fire after the
previous Promise resolves (per Bun docs and §3 of our research notes).
Two `runSync` invocations cannot overlap, so we don't need a mutex.

## 8. Scheduling — `Bun.cron`

```typescript
// src/confluence/scheduler.ts (sketch)
export function startConfluenceScheduler(deps: SchedulerDeps): () => Promise<void> {
  const job = Bun.cron(deps.schedule, async () => {
    try {
      const result = await runSync(deps.syncDeps);
      log.info({ ...result, label: deps.syncDeps.label }, "confluence sync ok");
    } catch (err) {
      log.error({ err, label: deps.syncDeps.label }, "confluence sync failed");
    }
  });
  return async () => { await job.stop(); };
}
```

The exact `Bun.cron` return-type and stop signature must be verified
against the installed Bun version using the LSP — the API stabilised in
1.3.12 and small shape drift is plausible. Treat the snippet above as
pseudocode pending LSP verification (per the project's `CLAUDE.md` LSP
guidance and the prior-art warning in commit `6c87e3d`).

The scheduler starts from `src/server.ts` immediately after the vault
watcher is up:

```typescript
const vault = await startVaultWatcher(cfg.VAULT_PATH);
const stopConfluence = cfg.CONFLUENCE_BASE_URL
  ? startConfluenceScheduler({ ... })
  : async () => {};
```

If `CONFLUENCE_BASE_URL` is absent, the scheduler is silently skipped —
the bot remains usable without any Confluence integration, the same way
it works today.

### One eager sync at startup

The cron fires on the schedule, not at startup. We trigger one sync
immediately on boot before scheduling the next, so the bot has fresh
content the moment it accepts webhooks rather than waiting up to one
interval. Errors during this initial sync log but do not crash the bot —
the wiki layer falls back to whatever's already on disk.

## 9. Configuration

New env vars (added to `src/config.ts` zod schema):

```typescript
CONFLUENCE_BASE_URL: z.string().url().optional(),
CONFLUENCE_PAT: z.string().min(1).optional(),
CONFLUENCE_LABEL: z.string().min(1).default("bot-kb"),
CONFLUENCE_SYNC_CRON: z.string().min(1).default("0 */6 * * *"),
CONFLUENCE_VAULT_SUBDIR: z.string().min(1).default("confluence"),
```

Validation rule: if any of `CONFLUENCE_BASE_URL` or `CONFLUENCE_PAT` is
set, both must be set. The Confluence integration is opt-in as a unit;
half-configured is invalid.

`.env.example` gets the same five keys with comments explaining where to
get the PAT and how to pick a cron expression. README's "Knowledge-base
search" section gets a new sub-section "Confluence sync (optional)"
mirroring this design.

## 10. Error handling

| Failure | Behaviour |
|---|---|
| `CONFLUENCE_*` not configured | Scheduler not started. Bot runs as today. |
| One of two required Confluence vars missing | Startup config validation fails (existing zod path). |
| Initial `runSync` at startup throws | Logged at `error` level, bot continues. Vault keeps any previously-synced files; subsequent scheduled runs retry. |
| Scheduled `runSync` throws | Logged at `error` level, scheduler keeps the next fire. |
| Single page fetch / convert throws inside `runSync` | Caught per-page, logged with `page_id`, that page is skipped, sync continues. Stale local copy (if any) is **not** deleted. |
| Confluence returns 401 | Logged at `error` level. PAT likely expired. No special handling — operator must rotate the PAT. |
| Confluence returns 5xx | Logged. Same as any other throw. |
| Local filesystem write fails | Logged. That page is skipped. Reconciliation deletion pass still runs for everything else. |
| Page in vault has `confluence_page_id` frontmatter but is not in the label's current set | Deleted on this run. |
| Page in vault under `confluence/` has no `confluence_page_id` frontmatter | Ignored — never deleted. Useful for hand-authored notes a human has dropped under the same subdir. |

We deliberately do not retry inside `runSync`. The whole sync runs
again on the next cron tick; transient failures self-heal.

## 11. Performance

| Metric | Expected |
|---|---|
| Cold sync (10 pages, no local cache) | <2s on a healthy network |
| Warm sync (10 pages, all versions unchanged) | <500ms (1 search call, no writes) |
| Per-page disk write | <5ms (small files, atomic rename) |
| Vault rebuild after one sync | 1× ~50ms (debounce collapses the burst — see §7) |
| Memory footprint | negligible — Confluence responses parsed and discarded per page |

## 12. Testing

- **`test/confluence-convert.test.ts`** — Turndown round-trips on a small
  fixture HTML representative of Confluence `body.view` (heading, para,
  list, code block, link, table). Asserts headings are `#` style and code
  blocks are fenced.
- **`test/confluence-sync.test.ts`** — exercises `runSync` against a
  fake `client` (in-memory page list) and a temp directory. Cases:
  - Cold start: 3 pages → 3 files written, all under `confluence/`,
    each with the expected frontmatter shape.
  - Idempotent re-run: same input → 0 writes, 3 skips.
  - Version bump: one page's `version.number` increments → 1 write,
    2 skips.
  - Label removal: one page disappears from the search result → file
    deleted, frontmatter-less files preserved.
  - Failure isolation: one page's converter throws → other pages still
    sync, throwing page is logged and skipped, no orphan `.tmp` left
    behind.
- **`test/confluence-client.test.ts`** — happy-path API call with
  `fetch` mocked. Asserts URL shape, `Authorization` header, pagination
  loop terminates on missing `_links.next`.
- **`test/atomic-write.test.ts`** — concurrent reader hammering a file
  while a writer calls `atomicWrite` repeatedly. Reader must always see
  either old or new content, never empty / partial.
- **No new test for `scheduler.ts`.** The scheduler is a thin wrapper
  around `Bun.cron`; testing the timer is testing Bun. We rely on
  manual smoke (cron fires on the schedule, sync logs the result).

## 13. Webhook upgrade path (deferred)

The label-driven sync is by definition eventually consistent — content
becomes available to the bot up to one cron cycle late. For workflows
where freshness matters more (e.g. a runbook updated minutes before an
incident), the future upgrade is a Confluence webhook trigger.

Confluence DC supports webhooks configured per-host
(`Settings → System → Webhooks`). Events of interest:
`page_updated`, `page_removed`, `label_added`, `label_removed`. The bot
exposes:

```
POST /confluence/webhook
   X-Atlassian-Webhook-Identifier: <shared secret>
   { event, page: { id, version, ... } }
```

The handler dispatches to one of two functions on the existing sync
module:

- `syncOnePage(pageId)` — fetch + convert + atomicWrite for a single id.
  Used for `page_updated`, `label_added`.
- `forgetOnePage(pageId)` — delete the local file. Used for `page_removed`,
  `label_removed`.

Both share the per-page primitives that `runSync` already calls — the
webhook handler is ≲30 lines of glue.

The cron stays running as a safety net (handles missed webhooks and
backfills any state drift). Cron interval can be relaxed to once/24h
once webhooks are trusted.

## 14. Implementation references

| To learn | Read |
|---|---|
| `Bun.cron` callback overload, return type, stop semantics | [Bun docs: Cron](https://bun.com/docs/runtime/cron) — verify against installed version using LSP |
| Confluence DC REST API — search by CQL | `<base>/rest/api/content/search?cql=...` (interactive Swagger at `<base>/plugins/servlet/restbrowser`) |
| Confluence DC REST API — content with rendered body | `GET /rest/api/content/{id}?expand=body.view,version,space` |
| PAT creation flow | `<base>/plugins/personalaccesstokens/usertokens.action` |
| Turndown options & rules API | https://github.com/mixmark-io/turndown#options |
| Existing wiki layer the sync feeds | `docs/plans/2026-04-30-wiki-browse-then-read-design.md` (especially §2 catalog format and §12.1 concurrency rules) |
| chokidar `awaitWriteFinish` semantics | https://github.com/paulmillr/chokidar#path-filtering — the option is documented under the constructor options table |

Per the project's `CLAUDE.md` LSP guidance and the prior-art note in
commit `6c87e3d`: do not assume the shape of `Bun.cron`'s return value,
the Confluence response, or any third-party type. Resolve each against
the installed version with the LSP tool before relying on it.

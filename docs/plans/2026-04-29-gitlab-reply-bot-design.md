# GitLab Reply Bot — Design

**Date:** 2026-04-29
**Status:** Approved
**Owner:** buddykunzz@gmail.com

## Goal

Build a GitLab bot that automatically replies to issues on a self-hosted GitLab instance. The bot uses GitHub's Copilot SDK (`@github/copilot-sdk`) as its LLM service and an Obsidian vault (~100 markdown notes on disk) as a domain knowledge base.

The bot should answer general programming questions from the model's own knowledge and consult the Obsidian vault only when the question looks domain-specific.

## Non-goals (v1)

- Vector embeddings / semantic search — BM25 lexical search is sufficient for ~100 notes.
- Multi-tenant or multi-GitLab-instance support.
- Web UI / admin dashboard.
- Streaming the reply back to GitLab.
- Replacing human reviewers — this is an assistive tool, not a triage replacement.

## Architecture

Single Elysia process (Bun runtime) with three layers:

1. **Webhook ingress** — Elysia HTTP server receives GitLab webhooks, verifies the shared secret, deduplicates events, filters to relevant ones, and acknowledges with `200 OK` immediately.
2. **Reply orchestrator** — async worker pool with a concurrency cap; per event, runs a `copilot-sdk` session with a `searchWiki` tool registered, then posts the resulting comment back to GitLab.
3. **Knowledge layer** — BM25 in-memory index built from the Obsidian vault directory at startup; rebuilt on file change via `chokidar`.

```
                ┌───────────────────────────────────────────────────┐
                │  Elysia HTTP server (Bun)                         │
                │                                                   │
GitLab ─webhook▶│  POST /gitlab/webhook                             │
                │     │                                             │
                │     ▼                                             │
                │  verify → filter → dedup → enqueue → 200 OK       │
                │     │                                             │
                │     ▼                                             │
                │  In-process queue (FIFO, cap MAX_CONCURRENT=5)    │
                │     │                                             │
                │     ▼                                             │
                │  Orchestrator                                     │
                │     │                                             │
                │     ▼                                             │
                │  copilot-sdk session ─── tool: searchWiki ───┐    │
                │     │                                        │    │
                │     │                       ┌────────────────▼─┐  │
                │     │                       │  BM25 index      │  │
                │     │                       │  (in-memory,     │  │
                │     │                       │   rebuilt on     │  │
                │     │                       │   vault change)  │  │
                │     │                       └──────────────────┘  │
                │     ▼                                             │
                │  GitLab REST: POST issue note ─────────────────── │─▶ GitLab
                └───────────────────────────────────────────────────┘
```

## Tech stack

| Concern | Choice | Reasoning |
|---|---|---|
| Runtime | Bun | Native to Elysia, single-binary Docker story |
| HTTP framework | Elysia | User requirement |
| Schema validation | Elysia + TypeBox (built-in) | No extra dep |
| LLM | `@github/copilot-sdk` | User requirement; supports tool-calling |
| Markdown parsing | `gray-matter` | Frontmatter + body |
| Lexical search | `flexsearch` (or `wink-bm25-text-search`) | Pure JS, indexes 100 notes in ms |
| Persistent dedup | `bun:sqlite` | Built-in, zero install, survives restarts |
| Logger | `pino` | Structured JSON logs |
| Env config | `zod` | Fail-fast on missing env at startup |
| File watching | `chokidar` | Vault hot-reload |
| Tests | Bun built-in test runner | No extra deps |

## Project structure

```
reply-bot/
├── src/
│   ├── server.ts                # Elysia app + startup wiring
│   ├── config.ts                # zod-validated env
│   ├── routes/
│   │   └── webhook.ts           # POST /gitlab/webhook
│   ├── gitlab/
│   │   ├── verify.ts            # X-Gitlab-Token check (constant-time)
│   │   ├── client.ts            # tiny REST wrapper (post note, get notes)
│   │   └── filters.ts           # "should we reply?" rules
│   ├── bot/
│   │   ├── orchestrator.ts      # one issue/comment → one reply
│   │   ├── queue.ts             # in-process FIFO with concurrency cap
│   │   ├── prompts.ts           # system prompt template
│   │   └── tools/
│   │       └── searchWiki.ts    # tool exposed to the LLM
│   ├── wiki/
│   │   ├── loader.ts            # walk vault dir, parse markdown
│   │   ├── index.ts             # build + query BM25
│   │   └── watcher.ts           # chokidar → rebuild on change
│   ├── store/
│   │   └── dedup.ts             # bun:sqlite-backed processed-event set
│   └── lib/
│       └── log.ts
├── test/
│   ├── filters.test.ts
│   ├── dedup.test.ts
│   ├── verify.test.ts
│   ├── wiki-index.test.ts
│   ├── queue.test.ts
│   └── orchestrator.test.ts     # with mocked GitLab + copilot-sdk
├── docs/plans/2026-04-29-gitlab-reply-bot-design.md
├── data/                        # gitignored; SQLite + runtime files
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
└── README.md
```

## Triggers

The bot replies in exactly two cases:

1. **New issue opened** — every new issue triggers one reply.
2. **Comment on an existing issue mentions `@<bot-username>`** — only when the comment author is not the bot itself.

All other events are dropped at the filter layer.

## Loop / safety guards (non-negotiable)

1. Drop any event where `author.username === GITLAB_BOT_USERNAME`.
2. Dedup by `(object_kind, id, updated_at)` via `bun:sqlite` with 7-day TTL — prevents redelivery double-replies and survives restarts.
3. For comment events: only proceed if `note.body.includes('@' + GITLAB_BOT_USERNAME)`.
4. System prompt instructs the LLM to cite vault notes by path or say "I don't have enough info" — no fabrication.
5. Footer appended to every comment so users always know it's automated:
   ```
   ---
   _🤖 auto-reply from @wiki-bot — mention me to follow up_
   ```
6. `BOT_DRY_RUN=true` env logs the would-be comment instead of posting. Recommended for first 24h in production.

## Data flow (new issue)

1. GitLab POSTs `{object_kind: "issue", object_attributes: {action: "open", ...}, user: {username, ...}, project: {...}}` to `/gitlab/webhook`.
2. `verify.ts` constant-time compares `X-Gitlab-Token` to `GITLAB_WEBHOOK_SECRET`. 401 on mismatch.
3. `filters.ts`:
   - `object_kind in {"issue", "note"}`
   - For `issue`: `action === "open"`
   - For `note`: `noteable_type === "Issue"` and body mentions bot
   - Author username ≠ `GITLAB_BOT_USERNAME`
4. `dedup.ts` checks SQLite for `(kind, id, updated_at)`. Skip if seen, otherwise mark.
5. Respond `200 OK` immediately.
6. `queue.enqueue(event)` — workers (cap `MAX_CONCURRENT_SESSIONS=5`) pull from the queue.
7. Worker calls `orchestrator.handle(event)`:
   - Builds system prompt (see §Prompts).
   - Builds user prompt: issue title + body (+ for follow-ups, last ~20 notes for thread context).
   - `client.createSession({ model, tools: [searchWiki], onPermissionRequest: approveAll })`.
   - Sends prompt; awaits `session.idle`.
   - LLM may call `searchWiki(query)` → BM25 returns top 5 (title, path, excerpt, score). LLM reads, decides.
   - Final assistant message → append signature footer.
8. `gitlab.client.postNote(projectId, issueIid, body)` with retry x3 + exp backoff.
9. Log: `{event_id, issue_iid, used_wiki, notes_cited, latency_ms}`.

## Data flow (follow-up comment)

Identical to new-issue flow, except:

- Filter requires `@<bot>` mention in note body.
- Orchestrator additionally fetches up to 20 prior notes from the issue for thread context.
- Reply is posted to the same issue (a regular note — GitLab doesn't have hard "reply to comment" semantics for issue notes).

## Concurrency model

- In-process FIFO queue (plain array + worker loop).
- `MAX_CONCURRENT_SESSIONS=5` workers run in parallel.
- If queue depth > 100, log a warning (capacity signal — not a hard cap for v1).
- If process restarts mid-flight, the in-flight event is lost; GitLab webhook retry + dedup will pick it up on redelivery (assuming GitLab retries within the dedup TTL).

## Configuration (env vars)

```env
GITLAB_BASE_URL=http://gitlab.local
GITLAB_TOKEN=glpat-xxxxx              # PAT from dedicated bot user, scope: api
GITLAB_BOT_USERNAME=wiki-bot
GITLAB_WEBHOOK_SECRET=replace-me-32-bytes-random
VAULT_PATH=/data/obsidian-vault
COPILOT_MODEL=claude-sonnet-4.5
LOG_LEVEL=info
BOT_DRY_RUN=true                       # flip to false after smoke test
PORT=3000
MAX_CONCURRENT_SESSIONS=5
```

All required env vars validated at startup via zod. Missing or malformed values crash the process before the HTTP listener binds.

## Auth model

- Dedicated GitLab user account `wiki-bot` (or chosen name).
- Personal Access Token for that user with scope `api`.
- Bot user added as **Reporter** to each project — sufficient for commenting on issues.
- Webhook configured per-project (or once at the group level): URL `http://your-host:3000/gitlab/webhook`, Secret token = `GITLAB_WEBHOOK_SECRET`, triggers `Issues events` + `Comments`.

## Prompts

System prompt (rough shape — refined during implementation):

```
You are a GitLab issue-reply bot for an internal team.

You have access to a tool `search_wiki(query)` that searches an internal
Obsidian knowledge base of ~100 markdown notes. Use it ONLY when the question
looks like it's about internal tools, internal processes, project-specific
conventions, or domain-specific decisions.

Do NOT use it for general programming questions you can answer from your own
knowledge.

Rules:
- If you use the wiki, cite the note path(s) you relied on.
- If you don't have enough information, say so plainly — do NOT make things up.
- Keep replies under ~250 words unless the question genuinely needs more.
- Use markdown. Code blocks for code.
```

User prompt is the issue title + body, with `[Follow-up thread context]` block when handling a comment.

## Error handling

| Failure | Behavior |
|---|---|
| Webhook signature mismatch | 401, log warn, no processing |
| Webhook payload schema invalid | 400, log warn |
| Vault unreadable at startup | crash with clear error; never start half-broken |
| Vault file deleted at runtime | watcher rebuilds index; stale references return "not found" gracefully from the tool |
| copilot-sdk error / timeout | log, **stay silent** — do not post a "bot broken" comment |
| GitLab API 5xx on post | retry x3, exp backoff (1s, 2s, 4s), then drop + log |
| Tool call from LLM is malformed | tool returns error string; LLM can retry or give up |
| Queue depth > 100 | log warn (capacity signal) |

## Testing strategy

- **Unit tests (Bun):** `verify.ts`, `filters.ts`, `dedup.ts`, BM25 index roundtrip, queue concurrency, prompt builder.
- **Integration:** real Elysia app + canned GitLab webhook payload + mocked GitLab client + mocked copilot session → asserts the expected comment body would be posted.
- **Manual smoke test:** dev project on the self-hosted GitLab, real bot user, `BOT_DRY_RUN=true`, open ≥5 test issues spanning topics (in-vault, general programming, ambiguous, off-topic, follow-up `@bot`). Eyeball outputs.

## Future migration paths (not in v1, just so we know they're cheap)

- **Embeddings:** swap `wiki/index.ts` BM25 for a vector store; the `searchWiki` tool surface stays the same.
- **Multi-process scaling:** extract `bot/queue.ts` to Redis (BullMQ) and run multiple bot processes against the same queue. The orchestrator code itself stays unchanged.
- **Docker deployment:** vault and `data/` SQLite mount as named volumes; image is single Bun binary.

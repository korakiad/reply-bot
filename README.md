# reply-bot

Self-hosted GitLab issue-reply bot. Uses GitHub Copilot SDK for LLM responses
and an Obsidian vault as a domain knowledge base.

See `docs/plans/2026-04-29-gitlab-reply-bot-design.md` for the full design.

## Prerequisites

- Bun ≥ 1.1
- GitHub Copilot CLI installed and authenticated. Verify with
  `copilot --version`; if you've never logged in, run `copilot auth login`
  (or follow https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli).
  The bot creates a fresh Copilot session per webhook event and will fail
  silently in logs if the CLI isn't authenticated — check this first if
  replies aren't appearing.
- A self-hosted GitLab instance reachable from the bot host

## Setup

1. Create a dedicated GitLab user (e.g. `wiki-bot`).
2. Generate a Personal Access Token for that user with scope `api`.
3. Add the bot user as **Reporter** to each project the bot should reply on.
4. In each project (or once at the group level), add a webhook:
   - URL: `http://<bot-host>:3000/gitlab/webhook`
   - Secret token: pick a long random string (use it as `GITLAB_WEBHOOK_SECRET`)
   - Triggers: **Issues events** and **Comments**
5. Copy `.env.example` to `.env` and fill in real values. Required:
   `GITLAB_BASE_URL`, `GITLAB_TOKEN`, `GITLAB_BOT_USERNAME`,
   `GITLAB_WEBHOOK_SECRET` (≥16 chars), `VAULT_PATH`. Everything else
   has a sensible default — see `.env.example`.
6. Point `VAULT_PATH` at your Obsidian vault directory.

## Run

```bash
bun install
bun run dev      # auto-reload
# or
bun run start    # one-shot
```

## First-launch checklist

- The bot loads the vault into memory at startup. If you see no
  `vault loaded` log line within ~30s, check `VAULT_PATH` and your
  filesystem permissions.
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

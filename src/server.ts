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

const copilot = new CopilotClient({ logLevel: cfg.LOG_LEVEL } as never);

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

const app = new Elysia();
app.get("/health", () => ({ status: "ok", queueDepth: queue.depth() }));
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

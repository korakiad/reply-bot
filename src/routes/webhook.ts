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

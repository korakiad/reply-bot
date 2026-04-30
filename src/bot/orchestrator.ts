import { approveAll } from "@github/copilot-sdk";
import type { CopilotClient } from "@github/copilot-sdk";
import type { GitlabClient } from "../gitlab/client.ts";
import type { GitlabWebhook, NoteWebhook } from "../gitlab/types.ts";
import type { WikiIndex } from "../wiki/index.ts";
import { buildListWikiIndexTool } from "./tools/listWikiIndex.ts";
import { buildReadWikiNoteTool } from "./tools/readWikiNote.ts";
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
        tools: [
          buildListWikiIndexTool(opts.getIndex),
          buildReadWikiNoteTool(opts.getIndex),
        ],
        onPermissionRequest: approveAll,
        // SystemMessageAppendConfig: { mode?: "append", content?: string }
        // mode defaults to "append". Verified against @github/copilot-sdk v0.1.32
        // (see .refs/copilot-sdk/nodejs/src/types.ts:194-201).
        systemMessage: {
          mode: "append",
          content: buildSystemPrompt({ botUsername: opts.botUsername }),
        },
      } as never);

      try {
        const result = await session.sendAndWait({ prompt: userPrompt } as never);
        const content = result?.data?.content?.trim();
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
        // Wrap so a disconnect failure can't mask an underlying LLM error.
        try {
          await session.disconnect?.();
        } catch (err) {
          log.warn({ err, projectId, issueIid }, "session disconnect failed");
        }
      }
    },
  };
}

async function buildCommentPromptFromEvent(
  event: NoteWebhook,
  gitlab: GitlabClient,
  _botUsername: string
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
    } catch (err) {
      // best-effort context only — degraded reply is still usable
      log.debug(
        { err, projectId: event.project.id, issueIid },
        "listIssueNotes failed; replying without thread context"
      );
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

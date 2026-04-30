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
  return {
    listIndex: () => "",
    readNote: () => null,
  };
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
    expect(posts[0]!.projectId).toBe(7);
    expect(posts[0]!.iid).toBe(12);
    expect(posts[0]!.body).toContain(FAKE_REPLY);
    expect(posts[0]!.body).toContain("auto-reply");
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

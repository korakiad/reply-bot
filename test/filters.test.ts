import { describe, expect, it } from "bun:test";
import { shouldReply } from "../src/gitlab/filters.ts";
import type { GitlabWebhook } from "../src/gitlab/types.ts";

const BOT = "wiki-bot";

const issueOpened: GitlabWebhook = {
  object_kind: "issue",
  user: { username: "alice" },
  project: { id: 1 },
  object_attributes: {
    id: 100,
    iid: 1,
    action: "open",
    title: "x",
    description: "y",
    updated_at: "2026-04-29T00:00:00Z",
  },
};

describe("shouldReply", () => {
  it("accepts a new issue from a non-bot user", () => {
    expect(shouldReply(issueOpened, BOT)).toEqual({ reply: true });
  });

  it("rejects issue update", () => {
    const ev: GitlabWebhook = {
      ...issueOpened,
      object_attributes: { ...issueOpened.object_attributes, action: "update" },
    };
    expect(shouldReply(ev, BOT).reply).toBe(false);
  });

  it("rejects issue authored by the bot", () => {
    const ev: GitlabWebhook = { ...issueOpened, user: { username: BOT } };
    expect(shouldReply(ev, BOT).reply).toBe(false);
  });

  it("accepts a comment that mentions the bot", () => {
    const ev: GitlabWebhook = {
      object_kind: "note",
      user: { username: "alice" },
      project: { id: 1 },
      object_attributes: {
        id: 200,
        noteable_type: "Issue",
        note: "Hey @wiki-bot can you help?",
        updated_at: "2026-04-29T00:00:00Z",
      },
      issue: { iid: 1, id: 100 },
    };
    expect(shouldReply(ev, BOT).reply).toBe(true);
  });

  it("rejects a comment without bot mention", () => {
    const ev: GitlabWebhook = {
      object_kind: "note",
      user: { username: "alice" },
      project: { id: 1 },
      object_attributes: {
        id: 200,
        noteable_type: "Issue",
        note: "Just a regular comment",
        updated_at: "2026-04-29T00:00:00Z",
      },
      issue: { iid: 1, id: 100 },
    };
    expect(shouldReply(ev, BOT).reply).toBe(false);
  });

  it("rejects a note authored by the bot itself", () => {
    const ev: GitlabWebhook = {
      object_kind: "note",
      user: { username: BOT },
      project: { id: 1 },
      object_attributes: {
        id: 200,
        noteable_type: "Issue",
        note: "@wiki-bot self-mention loop trap",
        updated_at: "2026-04-29T00:00:00Z",
      },
      issue: { iid: 1, id: 100 },
    };
    expect(shouldReply(ev, BOT).reply).toBe(false);
  });

  it("rejects a note on a merge request", () => {
    const ev: GitlabWebhook = {
      object_kind: "note",
      user: { username: "alice" },
      project: { id: 1 },
      object_attributes: {
        id: 200,
        noteable_type: "MergeRequest",
        note: "@wiki-bot help",
        updated_at: "2026-04-29T00:00:00Z",
      },
    };
    expect(shouldReply(ev, BOT).reply).toBe(false);
  });
});

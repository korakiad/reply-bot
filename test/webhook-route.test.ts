import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import { registerWebhookRoute } from "../src/routes/webhook.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("POST /gitlab/webhook", () => {
  it("rejects with 401 on bad token", async () => {
    const app = new Elysia();
    registerWebhookRoute(app, {
      webhookSecret: "good-secret-and-this-is-long-enough",
      botUsername: "wiki-bot",
      onAccept: async () => {},
      hasSeen: () => false,
      markSeen: () => {},
    });

    const res = await app.handle(
      new Request("http://localhost/gitlab/webhook", {
        method: "POST",
        headers: {
          "X-Gitlab-Token": "wrong",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ object_kind: "issue" }),
      })
    );
    expect(res.status).toBe(401);
  });

  it("accepts valid event and calls onAccept once", async () => {
    let accepted = 0;
    const app = new Elysia();
    const SECRET = "good-secret-and-this-is-long-enough";
    registerWebhookRoute(app, {
      webhookSecret: SECRET,
      botUsername: "wiki-bot",
      onAccept: async () => {
        accepted++;
      },
      hasSeen: () => false,
      markSeen: () => {},
    });

    const payload = {
      object_kind: "issue",
      user: { username: "alice" },
      project: { id: 1 },
      object_attributes: {
        id: 1,
        iid: 1,
        action: "open",
        title: "x",
        description: "y",
        updated_at: "2026-04-29T00:00:00Z",
      },
    };

    const res = await app.handle(
      new Request("http://localhost/gitlab/webhook", {
        method: "POST",
        headers: {
          "X-Gitlab-Token": SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      })
    );
    expect(res.status).toBe(200);
    // Fire-and-forget — wait one tick for the dispatch.
    await sleep(5);
    expect(accepted).toBe(1);
  });

  it("dedups redelivered events", async () => {
    let accepted = 0;
    const seenIds = new Set<string>();
    const app = new Elysia();
    const SECRET = "good-secret-and-this-is-long-enough";
    registerWebhookRoute(app, {
      webhookSecret: SECRET,
      botUsername: "wiki-bot",
      onAccept: async () => {
        accepted++;
      },
      hasSeen: (id) => seenIds.has(id),
      markSeen: (id) => {
        seenIds.add(id);
      },
    });

    const payload = {
      object_kind: "issue",
      user: { username: "alice" },
      project: { id: 1 },
      object_attributes: {
        id: 42,
        iid: 1,
        action: "open",
        title: "x",
        description: "y",
        updated_at: "2026-04-29T00:00:00Z",
      },
    };

    const fire = () =>
      app.handle(
        new Request("http://localhost/gitlab/webhook", {
          method: "POST",
          headers: {
            "X-Gitlab-Token": SECRET,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        })
      );

    await fire();
    await fire();
    await sleep(5);
    expect(accepted).toBe(1);
  });

  it("filters out events that should not be replied to", async () => {
    let accepted = 0;
    const app = new Elysia();
    const SECRET = "good-secret-and-this-is-long-enough";
    registerWebhookRoute(app, {
      webhookSecret: SECRET,
      botUsername: "wiki-bot",
      onAccept: async () => {
        accepted++;
      },
      hasSeen: () => false,
      markSeen: () => {},
    });

    const payload = {
      object_kind: "issue",
      user: { username: "wiki-bot" }, // self-authored — should be filtered
      project: { id: 1 },
      object_attributes: {
        id: 1,
        iid: 1,
        action: "open",
        title: "x",
        description: "y",
        updated_at: "2026-04-29T00:00:00Z",
      },
    };
    const res = await app.handle(
      new Request("http://localhost/gitlab/webhook", {
        method: "POST",
        headers: {
          "X-Gitlab-Token": SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      })
    );
    expect(res.status).toBe(200);
    await sleep(5);
    expect(accepted).toBe(0);
  });
});

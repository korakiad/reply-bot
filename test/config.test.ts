import { describe, expect, it } from "bun:test";
import { loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  it("returns parsed config when env is complete", () => {
    const cfg = loadConfig({
      GITLAB_BASE_URL: "http://gitlab.local",
      GITLAB_TOKEN: "glpat-x",
      GITLAB_BOT_USERNAME: "wiki-bot",
      GITLAB_WEBHOOK_SECRET: "s".repeat(32),
      VAULT_PATH: "/tmp/vault",
      COPILOT_MODEL: "claude-sonnet-4.5",
      PORT: "3000",
      LOG_LEVEL: "info",
      BOT_DRY_RUN: "true",
      MAX_CONCURRENT_SESSIONS: "5",
    });
    expect(cfg.PORT).toBe(3000);
    expect(cfg.BOT_DRY_RUN).toBe(true);
    expect(cfg.MAX_CONCURRENT_SESSIONS).toBe(5);
  });

  it("throws when a required var is missing", () => {
    expect(() =>
      loadConfig({
        GITLAB_BASE_URL: "http://gitlab.local",
        // GITLAB_TOKEN missing
      } as Record<string, string>)
    ).toThrow();
  });

  it("throws when GITLAB_WEBHOOK_SECRET is too short", () => {
    expect(() =>
      loadConfig({
        GITLAB_BASE_URL: "http://gitlab.local",
        GITLAB_TOKEN: "glpat-x",
        GITLAB_BOT_USERNAME: "wiki-bot",
        GITLAB_WEBHOOK_SECRET: "short",
        VAULT_PATH: "/tmp/vault",
        COPILOT_MODEL: "claude-sonnet-4.5",
      } as Record<string, string>)
    ).toThrow();
  });
});

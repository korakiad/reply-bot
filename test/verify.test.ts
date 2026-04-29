import { describe, expect, it } from "bun:test";
import { verifyGitlabToken } from "../src/gitlab/verify.ts";

describe("verifyGitlabToken", () => {
  it("returns true when tokens match exactly", () => {
    expect(verifyGitlabToken("supersecret", "supersecret")).toBe(true);
  });

  it("returns false when tokens differ", () => {
    expect(verifyGitlabToken("supersecret", "other")).toBe(false);
  });

  it("returns false when one is empty", () => {
    expect(verifyGitlabToken("", "supersecret")).toBe(false);
    expect(verifyGitlabToken("supersecret", "")).toBe(false);
  });

  it("returns false when received is undefined", () => {
    expect(verifyGitlabToken(undefined, "supersecret")).toBe(false);
  });
});

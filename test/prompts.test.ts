import { describe, expect, it } from "bun:test";
import { buildSystemPrompt, buildIssuePrompt, buildCommentPrompt } from "../src/bot/prompts.ts";

describe("prompts", () => {
  it("system prompt mentions both wiki tools and the cite-or-decline rule", () => {
    const sys = buildSystemPrompt({ botUsername: "wiki-bot" });
    expect(sys).toContain("list_wiki_index");
    expect(sys).toContain("read_wiki_note");
    expect(sys).not.toContain("search_wiki");
    expect(sys).toContain("cite");
    expect(sys.toLowerCase()).toContain("don't have enough");
  });

  it("issue prompt includes title and body", () => {
    const p = buildIssuePrompt({
      title: "How do I deploy the worker?",
      body: "I'm new and confused.",
      author: "alice",
    });
    expect(p).toContain("How do I deploy the worker?");
    expect(p).toContain("alice");
    expect(p).toContain("I'm new and confused.");
  });

  it("comment prompt includes thread context", () => {
    const p = buildCommentPrompt({
      issueTitle: "Deploy question",
      issueBody: "How do I deploy?",
      commentBody: "@wiki-bot any update?",
      threadContext: ["alice: tried docker", "wiki-bot: see /deploy.md"],
      author: "bob",
    });
    expect(p).toContain("Deploy question");
    expect(p).toContain("@wiki-bot any update?");
    expect(p).toContain("alice: tried docker");
    expect(p).toContain("bob");
  });
});

import { describe, expect, it } from "bun:test";
import { createWikiIndex } from "../src/wiki/index.ts";
import type { Note } from "../src/wiki/loader.ts";

const notes: Note[] = [
  {
    path: "/v/sso.md",
    relativePath: "auth/sso.md",
    title: "Internal SSO setup",
    frontmatter: {},
    body: "We use Keycloak for SSO. The realm is acme-corp.",
  },
  {
    path: "/v/migrations.md",
    relativePath: "db/migrations.md",
    title: "Database migration policy",
    frontmatter: {},
    body: "All DB migrations must be reversible. Use the reversible_migration helper.",
  },
  {
    path: "/v/onboarding.md",
    relativePath: "people/onboarding.md",
    title: "Onboarding new engineers",
    frontmatter: {},
    body: "First, set up your laptop. Then read the runbook.",
  },
];

describe("createWikiIndex", () => {
  it("returns relevant notes for a query", () => {
    const idx = createWikiIndex(notes);
    const hits = idx.search("how do I configure SSO with keycloak", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].relativePath).toBe("auth/sso.md");
  });

  it("returns empty array for an unrelated query", () => {
    const idx = createWikiIndex(notes);
    const hits = idx.search("tropical fruit recipes", 5);
    expect(hits).toEqual([]);
  });

  it("limits results by topK", () => {
    const idx = createWikiIndex(notes);
    const hits = idx.search("the", 1);
    expect(hits.length).toBeLessThanOrEqual(1);
  });
});

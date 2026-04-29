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

// Generous timeout: first test triggers a one-time ~22 MB model download
// (cached on disk for subsequent runs) plus the in-process ONNX init.
const SLOW = 60_000;

describe("createWikiIndex", () => {
  it(
    "returns relevant notes for a query",
    async () => {
      const idx = await createWikiIndex(notes);
      const hits = await idx.search("how do I configure SSO with keycloak", 5);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]!.relativePath).toBe("auth/sso.md");
    },
    SLOW
  );

  it(
    "returns empty array for a semantically unrelated query",
    async () => {
      const idx = await createWikiIndex(notes);
      const hits = await idx.search("tropical fruit recipes", 5);
      expect(hits).toEqual([]);
    },
    SLOW
  );

  it(
    "limits results by topK",
    async () => {
      const idx = await createWikiIndex(notes);
      const hits = await idx.search("the", 1);
      expect(hits.length).toBeLessThanOrEqual(1);
    },
    SLOW
  );

  it(
    "matches paraphrased queries (semantic, not lexical)",
    async () => {
      const idx = await createWikiIndex(notes);
      // Note body says "All DB migrations must be reversible" — the query says
      // "rollback" / "schema change", overlapping zero words. A lexical index
      // wouldn't find this; a semantic one should.
      const hits = await idx.search("how do I roll back a schema change", 5);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]!.relativePath).toBe("db/migrations.md");
    },
    SLOW
  );
});

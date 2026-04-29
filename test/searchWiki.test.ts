import { describe, expect, it } from "bun:test";
import { searchWikiHandler } from "../src/bot/tools/searchWiki.ts";
import type { WikiIndex, WikiHit } from "../src/wiki/index.ts";

function fakeIndex(hits: WikiHit[]): WikiIndex {
  return { search: async () => hits };
}

describe("searchWikiHandler", () => {
  it("returns markdown blocks with title, path, excerpt", async () => {
    const idx = fakeIndex([
      {
        relativePath: "auth/sso.md",
        title: "SSO setup",
        excerpt: "We use Keycloak for SSO.",
        similarity: 0.7,
      },
    ]);
    const out = await searchWikiHandler({ query: "sso" }, () => idx);
    expect(out).toContain("auth/sso.md");
    expect(out).toContain("SSO setup");
    expect(out).toContain("Keycloak");
  });

  it("returns a clear no-match message", async () => {
    const idx = fakeIndex([]);
    const out = await searchWikiHandler({ query: "nothing" }, () => idx);
    expect(out.toLowerCase()).toContain("no matches");
  });
});

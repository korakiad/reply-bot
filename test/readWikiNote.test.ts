import { describe, expect, it } from "bun:test";
import { readWikiNoteHandler } from "../src/bot/tools/readWikiNote.ts";
import type { WikiIndex } from "../src/wiki/index.ts";

function fakeIndex(bodies: Record<string, string>): WikiIndex {
  return {
    listIndex: () => "",
    readNote: (path) => bodies[path] ?? null,
  };
}

describe("readWikiNoteHandler", () => {
  it("returns the body for an existing path", () => {
    const idx = fakeIndex({ "auth/sso.md": "# SSO\n\nKeycloak realm `acme-corp`." });
    const out = readWikiNoteHandler({ path: "auth/sso.md" }, () => idx);
    expect(out).toContain("Keycloak realm `acme-corp`");
  });

  it("returns a helpful error message for an unknown path", () => {
    const idx = fakeIndex({});
    const out = readWikiNoteHandler({ path: "missing.md" }, () => idx);
    expect(out).toContain("Note not found: missing.md");
    expect(out).toContain("list_wiki_index");
  });
});

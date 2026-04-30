import { describe, expect, it } from "bun:test";
import { listWikiIndexHandler } from "../src/bot/tools/listWikiIndex.ts";
import type { WikiIndex } from "../src/wiki/index.ts";

function fakeIndex(catalog: string): WikiIndex {
  return {
    listIndex: () => catalog,
    readNote: () => null,
  };
}

describe("listWikiIndexHandler", () => {
  it("returns the catalog string from the index", () => {
    const idx = fakeIndex("# Wiki index\n\n_3 notes, auto-generated_\n\n## auth\n- `auth/sso.md` — SSO — k");
    const out = listWikiIndexHandler({}, () => idx);
    expect(out).toContain("# Wiki index");
    expect(out).toContain("auth/sso.md");
  });
});

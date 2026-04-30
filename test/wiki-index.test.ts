import { describe, expect, it } from "bun:test";
import { createWikiIndex } from "../src/wiki/index.ts";
import type { Note } from "../src/wiki/loader.ts";

function note(partial: Partial<Note> & Pick<Note, "relativePath">): Note {
  const filename = partial.relativePath.split("/").pop()!.replace(/\.md$/, "");
  return {
    path: partial.path ?? `/v/${partial.relativePath}`,
    relativePath: partial.relativePath,
    title: partial.title ?? filename,
    frontmatter: partial.frontmatter ?? {},
    body: partial.body ?? "",
  };
}

describe("WikiIndex.listIndex (auto-generated catalog)", () => {
  it("renders header with note count", () => {
    const idx = createWikiIndex([note({ relativePath: "auth/sso.md" })]);
    const out = idx.listIndex();
    expect(out).toContain("# Wiki index");
    expect(out).toContain("_1 notes, auto-generated_");
  });

  it("groups notes by frontmatter.tags[0]", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "auth/sso.md",
        frontmatter: { title: "SSO setup", tags: ["auth"] },
        body: "Keycloak details.",
      }),
    ]);
    const out = idx.listIndex();
    expect(out).toContain("## auth");
    expect(out).toMatch(/`auth\/sso\.md` — SSO setup — Keycloak details\./);
  });

  it("falls back to top-level folder when no tags", () => {
    const idx = createWikiIndex([
      note({ relativePath: "db/migrations.md", body: "x" }),
    ]);
    expect(idx.listIndex()).toContain("## db");
  });

  it("uses '(untagged)' for root-level files with no tags", () => {
    const idx = createWikiIndex([
      note({ relativePath: "root-note.md", body: "x" }),
    ]);
    expect(idx.listIndex()).toContain("## (untagged)");
    expect(idx.listIndex()).toContain("`root-note.md`");
  });

  it("falls back to first H1 for title when frontmatter.title is missing", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "db/migrations.md",
        frontmatter: {},
        body: "# Database migrations\n\nAll migrations must be reversible.",
      }),
    ]);
    expect(idx.listIndex()).toMatch(/Database migrations/);
  });

  it("falls back to filename when no frontmatter.title and no H1", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "misc/notes.md",
        frontmatter: {},
        body: "Just some text.",
      }),
    ]);
    expect(idx.listIndex()).toContain("`misc/notes.md` — notes — Just some text.");
  });

  it("uses frontmatter.description as summary when present", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "x.md",
        frontmatter: { description: "Two-line crisp description." },
        body: "# Other body\n\nIgnore me.",
      }),
    ]);
    expect(idx.listIndex()).toContain("Two-line crisp description.");
  });

  it("derives summary from first non-blank, non-heading body line", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "x.md",
        frontmatter: {},
        body: "# Heading\n\nThe useful summary line.\n\n## Subsection",
      }),
    ]);
    expect(idx.listIndex()).toContain("The useful summary line.");
  });

  it("truncates summary at 80 chars with ellipsis", () => {
    const long = "A".repeat(120);
    const idx = createWikiIndex([note({ relativePath: "x.md", body: long })]);
    const out = idx.listIndex();
    expect(out).toContain(`${"A".repeat(80)}…`);
    expect(out).not.toContain("A".repeat(81));
  });

  it("orders groups alphabetically with '(untagged)' last", () => {
    const idx = createWikiIndex([
      note({ relativePath: "z.md", body: "" }),
      note({
        relativePath: "auth/a.md",
        body: "",
        frontmatter: { tags: ["auth"] },
      }),
      note({
        relativePath: "billing/x.md",
        body: "",
        frontmatter: { tags: ["billing"] },
      }),
    ]);
    const out = idx.listIndex();
    const authIdx = out.indexOf("## auth");
    const billingIdx = out.indexOf("## billing");
    const untaggedIdx = out.indexOf("## (untagged)");
    expect(authIdx).toBeGreaterThan(0);
    expect(billingIdx).toBeGreaterThan(authIdx);
    expect(untaggedIdx).toBeGreaterThan(billingIdx);
  });

  it("orders rows alphabetically by relativePath within a group", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "auth/b.md",
        body: "",
        frontmatter: { tags: ["auth"] },
      }),
      note({
        relativePath: "auth/a.md",
        body: "",
        frontmatter: { tags: ["auth"] },
      }),
    ]);
    const out = idx.listIndex();
    expect(out.indexOf("`auth/a.md`")).toBeLessThan(out.indexOf("`auth/b.md`"));
  });

  it("renders header-only catalog when no notes", () => {
    const idx = createWikiIndex([]);
    const out = idx.listIndex();
    expect(out).toContain("_0 notes, auto-generated_");
    expect(out).not.toContain("## ");
  });
});

describe("WikiIndex.readNote", () => {
  it("returns the full body for an existing path", () => {
    const idx = createWikiIndex([
      note({
        relativePath: "auth/sso.md",
        body: "# SSO\n\nKeycloak realm `acme-corp`.\n\n## Endpoints\n- foo",
      }),
    ]);
    const body = idx.readNote("auth/sso.md");
    expect(body).toContain("Keycloak realm `acme-corp`");
    expect(body).toContain("## Endpoints");
  });

  it("returns null for an unknown path", () => {
    const idx = createWikiIndex([note({ relativePath: "auth/sso.md" })]);
    expect(idx.readNote("does/not/exist.md")).toBeNull();
  });

  it("matches exact path (case-sensitive, no fuzzy)", () => {
    const idx = createWikiIndex([
      note({ relativePath: "auth/sso.md", body: "x" }),
    ]);
    expect(idx.readNote("AUTH/SSO.MD")).toBeNull();
    expect(idx.readNote("sso.md")).toBeNull();
  });
});

describe("WikiIndex hand-curated index.md override", () => {
  it("returns the body of a note named 'index.md' verbatim", () => {
    const handCurated = "# My Hand-Curated Index\n\n- foo\n- bar";
    const idx = createWikiIndex([
      note({ relativePath: "index.md", body: handCurated }),
      note({ relativePath: "auth/sso.md", body: "should not appear" }),
    ]);
    expect(idx.listIndex()).toBe(handCurated);
  });

  it("readNote('index.md') still works when override is present", () => {
    const handCurated = "# Curated\n\n- a";
    const idx = createWikiIndex([
      note({ relativePath: "index.md", body: handCurated }),
    ]);
    expect(idx.readNote("index.md")).toBe(handCurated);
  });

  it("auto-generates when no 'index.md' note is present", () => {
    const idx = createWikiIndex([
      note({ relativePath: "auth/sso.md", body: "x" }),
    ]);
    expect(idx.listIndex()).toContain("_1 notes, auto-generated_");
  });
});

describe("WikiIndex snapshot immutability", () => {
  it("freezes the returned object", () => {
    const idx = createWikiIndex([note({ relativePath: "x.md" })]);
    expect(Object.isFrozen(idx)).toBe(true);
  });
});

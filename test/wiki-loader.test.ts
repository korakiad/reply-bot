import { describe, expect, it } from "bun:test";
import { loadVault } from "../src/wiki/loader.ts";

describe("loadVault", () => {
  it("loads markdown files recursively with frontmatter parsed", async () => {
    const notes = await loadVault("test/fixtures/vault");
    expect(notes).toHaveLength(2);
    const a = notes.find((n) => n.path.endsWith("note-a.md"));
    const b = notes.find((n) => n.path.endsWith("note-b.md"));
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a!.frontmatter.title).toBe("Internal SSO setup");
    expect(a!.body).toContain("Keycloak");
    expect(b!.frontmatter).toEqual({});
    expect(b!.body).toContain("reversible_migration");
  });

  it("derives a title from filename when no frontmatter title", async () => {
    const notes = await loadVault("test/fixtures/vault");
    const b = notes.find((n) => n.path.endsWith("note-b.md"))!;
    expect(b.title).toBe("note-b");
  });

  it("uses frontmatter title when present", async () => {
    const notes = await loadVault("test/fixtures/vault");
    const a = notes.find((n) => n.path.endsWith("note-a.md"))!;
    expect(a.title).toBe("Internal SSO setup");
  });
});

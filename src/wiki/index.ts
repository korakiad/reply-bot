// Browse-then-read wiki layer. Snapshot-immutable: every public method is a
// pure function over the snapshot built at construction time. Safe to share
// across concurrent callers (parent agent + sub-agents). See
// docs/plans/2026-04-30-wiki-browse-then-read-design.md §12.1.

import type { Note } from "./loader.ts";

const SUMMARY_MAX_CHARS = 80;
const HAND_CURATED_INDEX = "index.md";

// Public surface is just the two methods callers actually use. The internal
// catalog string and bodies Map are closure-private — exposing them as
// "ReadonlyMap"/"readonly" fields would be a type-only fiction (the runtime
// values would still be mutable references). Keeping them private makes the
// snapshot-immutability promise (design §12.1) a runtime guarantee.
export interface WikiIndex {
  listIndex(): string;
  readNote(path: string): string | null;
}

export function createWikiIndex(notes: readonly Note[]): WikiIndex {
  const bodies = new Map<string, string>();
  for (const n of notes) bodies.set(n.relativePath, n.body);
  const override = notes.find((n) => n.relativePath === HAND_CURATED_INDEX);
  const catalog = override ? override.body : renderCatalog(notes);
  return Object.freeze({
    listIndex: () => catalog,
    readNote: (path: string) => bodies.get(path) ?? null,
  });
}

function renderCatalog(notes: readonly Note[]): string {
  const header = `# Wiki index\n\n_${notes.length} notes, auto-generated_`;
  if (notes.length === 0) return header;

  const rows = notes.map((n) => ({
    group: deriveGroup(n),
    relativePath: n.relativePath,
    line: `- \`${n.relativePath}\` — ${deriveTitle(n)} — ${deriveSummary(n)}`,
  }));

  const groups = Array.from(new Set(rows.map((r) => r.group))).sort((a, b) => {
    if (a === "(untagged)") return 1;
    if (b === "(untagged)") return -1;
    return a.localeCompare(b);
  });

  const sections = groups.map((group) => {
    const groupRows = rows
      .filter((r) => r.group === group)
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      .map((r) => r.line)
      .join("\n");
    return `## ${group}\n${groupRows}`;
  });

  return `${header}\n\n${sections.join("\n\n")}`;
}

function deriveGroup(note: Note): string {
  const tags = note.frontmatter?.tags;
  if (typeof tags === "string" && tags.length > 0) return tags;
  if (Array.isArray(tags) && typeof tags[0] === "string" && tags[0].length > 0) {
    return tags[0];
  }
  const segments = note.relativePath.split("/");
  if (segments.length > 1 && segments[0]!.length > 0) return segments[0]!;
  return "(untagged)";
}

function deriveTitle(note: Note): string {
  const fmTitle = note.frontmatter?.title;
  if (typeof fmTitle === "string" && fmTitle.length > 0) return fmTitle;
  const h1 = extractFirstH1(note.body);
  if (h1) return h1;
  const filename = note.relativePath.split("/").pop() ?? note.relativePath;
  return filename.replace(/\.md$/i, "");
}

function deriveSummary(note: Note): string {
  const fmDesc = note.frontmatter?.description;
  if (typeof fmDesc === "string" && fmDesc.length > 0) {
    return truncate(fmDesc, SUMMARY_MAX_CHARS);
  }
  for (const raw of note.body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (line.startsWith("#")) continue;
    return truncate(line, SUMMARY_MAX_CHARS);
  }
  return "";
}

function extractFirstH1(body: string): string | null {
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const m = line.match(/^#\s+(.+)$/);
    if (m) return m[1]!.trim();
    return null; // first non-blank line wasn't an H1; give up
  }
  return null;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

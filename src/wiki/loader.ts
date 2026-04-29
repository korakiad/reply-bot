import { readdir, readFile } from "node:fs/promises";
import { join, basename, extname, relative } from "node:path";
import matter from "gray-matter";

export interface Note {
  /** Absolute or relative path on disk. */
  path: string;
  /** Path relative to the vault root, used for citations. */
  relativePath: string;
  /** Display title — frontmatter `title` if present, else filename without extension. */
  title: string;
  /** Parsed frontmatter object. Empty object if none. */
  frontmatter: Record<string, unknown>;
  /** Markdown body with frontmatter stripped. */
  body: string;
}

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      yield* walk(full);
    } else if (e.isFile() && extname(e.name).toLowerCase() === ".md") {
      yield full;
    }
  }
}

export async function loadVault(rootDir: string): Promise<Note[]> {
  const notes: Note[] = [];
  for await (const path of walk(rootDir)) {
    const raw = await readFile(path, "utf-8");
    const parsed = matter(raw);
    const fm = (parsed.data ?? {}) as Record<string, unknown>;
    const fmTitle = typeof fm.title === "string" ? fm.title : undefined;
    notes.push({
      path,
      relativePath: relative(rootDir, path).replace(/\\/g, "/"),
      title: fmTitle ?? basename(path, extname(path)),
      frontmatter: fm,
      body: parsed.content,
    });
  }
  return notes;
}

// Use the bare CJS export. Flexsearch's TS typings sometimes lag.
import FlexSearchPkg from "flexsearch";
import type { Note } from "./loader.ts";

const { Document } = FlexSearchPkg as unknown as {
  Document: new (opts: unknown) => {
    add(id: number, doc: Record<string, unknown>): void;
    search(
      query: string,
      opts?: { limit?: number; suggest?: boolean }
    ): Array<{
      field: string;
      result: number[];
    }>;
  };
};

export interface WikiHit {
  relativePath: string;
  title: string;
  excerpt: string;
}

export interface WikiIndex {
  search(query: string, topK: number): WikiHit[];
}

const EXCERPT_CHARS = 320;

function buildExcerpt(body: string, query: string): string {
  // naive: try to center the excerpt around the first matching token
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const lowerBody = body.toLowerCase();
  let center = -1;
  for (const t of tokens) {
    const idx = lowerBody.indexOf(t);
    if (idx !== -1) {
      center = idx;
      break;
    }
  }
  if (center === -1) {
    return body.slice(0, EXCERPT_CHARS).trim() + (body.length > EXCERPT_CHARS ? "…" : "");
  }
  const half = Math.floor(EXCERPT_CHARS / 2);
  const start = Math.max(0, center - half);
  const end = Math.min(body.length, start + EXCERPT_CHARS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < body.length ? "…" : "";
  return prefix + body.slice(start, end).trim() + suffix;
}

export function createWikiIndex(notes: Note[]): WikiIndex {
  const doc = new Document({
    document: {
      id: "id",
      index: ["title", "body"],
      store: ["relativePath", "title", "body"],
    },
    tokenize: "forward",
  });

  notes.forEach((n, i) => {
    doc.add(i, {
      id: i,
      title: n.title,
      body: n.body,
      relativePath: n.relativePath,
    });
  });

  return {
    search(query, topK) {
      // suggest:true enables best-effort matching when not all tokens are present —
      // necessary for natural-language queries like "how do I configure SSO".
      const raw = doc.search(query, { limit: topK, suggest: true });
      // Merge ids across all matched fields, preserving rank order.
      const seen = new Set<number>();
      const ordered: number[] = [];
      for (const fr of raw) {
        for (const id of fr.result) {
          if (!seen.has(id)) {
            seen.add(id);
            ordered.push(id);
            if (ordered.length >= topK) break;
          }
        }
        if (ordered.length >= topK) break;
      }
      return ordered.map((id) => {
        const n = notes[id]!;
        return {
          relativePath: n.relativePath,
          title: n.title,
          excerpt: buildExcerpt(n.body, query),
        };
      });
    },
  };
}

// Semantic search over the vault using local sentence-transformer embeddings.
// We use the Xenova/all-MiniLM-L6-v2 ONNX model via @huggingface/transformers —
// runs in-process under Bun, no API key, ~22MB one-time download cached on disk.
//
// Embeddings are L2-normalized, so cosine similarity is just a dot product.
// MIN_SIMILARITY filters out semantically-unrelated notes so the LLM doesn't
// see noise when its query is actually a general programming question.

import { pipeline } from "@huggingface/transformers";
import type { Note } from "./loader.ts";

const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
const MIN_SIMILARITY = 0.3;
const EXCERPT_CHARS = 320;

export interface WikiHit {
  relativePath: string;
  title: string;
  excerpt: string;
  similarity: number;
}

export interface WikiIndex {
  search(query: string, topK: number): Promise<WikiHit[]>;
}

type Extractor = (
  text: string,
  opts: { pooling: "mean"; normalize: boolean }
) => Promise<{ data: Float32Array }>;

let extractorPromise: Promise<Extractor> | null = null;
function getExtractor(): Promise<Extractor> {
  if (!extractorPromise) {
    extractorPromise = pipeline(
      "feature-extraction",
      EMBEDDING_MODEL
    ) as unknown as Promise<Extractor>;
  }
  return extractorPromise;
}

async function embed(text: string, extractor: Extractor): Promise<Float32Array> {
  const out = await extractor(text, { pooling: "mean", normalize: true });
  // Copy because the underlying buffer can be reused across calls in some
  // transformers.js versions.
  return new Float32Array(out.data);
}

function cosine(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

function buildExcerpt(body: string, query: string): string {
  const tokens = query.toLowerCase().split(/\s+/).filter((t) => t.length >= 4);
  const lowerBody = body.toLowerCase();
  let bestIdx = -1;
  let bestLen = 0;
  for (const t of tokens) {
    const idx = lowerBody.indexOf(t);
    if (idx !== -1 && t.length > bestLen) {
      bestIdx = idx;
      bestLen = t.length;
    }
  }
  if (bestIdx === -1) {
    return body.slice(0, EXCERPT_CHARS).trim() + (body.length > EXCERPT_CHARS ? "…" : "");
  }
  const half = Math.floor(EXCERPT_CHARS / 2);
  const start = Math.max(0, bestIdx - half);
  const end = Math.min(body.length, start + EXCERPT_CHARS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < body.length ? "…" : "";
  return prefix + body.slice(start, end).trim() + suffix;
}

export async function createWikiIndex(notes: Note[]): Promise<WikiIndex> {
  const extractor = await getExtractor();
  const vectors: Array<{ note: Note; vec: Float32Array }> = [];
  for (const note of notes) {
    const text = `${note.title}\n\n${note.body}`;
    const vec = await embed(text, extractor);
    vectors.push({ note, vec });
  }

  return {
    async search(query, topK) {
      if (vectors.length === 0) return [];
      const qVec = await embed(query, extractor);
      const scored = vectors
        .map((v) => ({ note: v.note, sim: cosine(qVec, v.vec) }))
        .filter((s) => s.sim >= MIN_SIMILARITY)
        .sort((a, b) => b.sim - a.sim)
        .slice(0, topK);
      return scored.map((s) => ({
        relativePath: s.note.relativePath,
        title: s.note.title,
        excerpt: buildExcerpt(s.note.body, query),
        similarity: s.sim,
      }));
    },
  };
}

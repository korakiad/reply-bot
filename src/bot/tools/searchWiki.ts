import { z } from "zod";
import { defineTool } from "@github/copilot-sdk";
import type { WikiIndex } from "../../wiki/index.ts";

export const searchWikiParameters = z.object({
  query: z
    .string()
    .min(1)
    .describe("The search query — usually a paraphrase of the issue text."),
});

export type SearchWikiArgs = z.infer<typeof searchWikiParameters>;

const TOP_K = 5;

export async function searchWikiHandler(
  args: SearchWikiArgs,
  getIndex: () => WikiIndex
): Promise<string> {
  const hits = await getIndex().search(args.query, TOP_K);
  if (hits.length === 0) {
    return "No matches in the internal wiki.";
  }
  return hits
    .map(
      (h, i) =>
        `### Result ${i + 1}: ${h.title}\n` +
        `**Path:** \`${h.relativePath}\`\n\n` +
        `${h.excerpt}\n`
    )
    .join("\n---\n\n");
}

export function buildSearchWikiTool(getIndex: () => WikiIndex) {
  return defineTool("search_wiki", {
    description:
      "Search the internal Obsidian wiki for notes relevant to the user's question. " +
      "Use ONLY when the question looks like it's about internal tools, processes, " +
      "project-specific conventions, or domain-specific decisions. " +
      "Do NOT use for general programming questions.",
    parameters: searchWikiParameters,
    handler: (args: SearchWikiArgs) => searchWikiHandler(args, getIndex),
  } as never);
}

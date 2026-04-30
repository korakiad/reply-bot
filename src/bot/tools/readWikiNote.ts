import { z } from "zod";
import { defineTool } from "@github/copilot-sdk";
import type { WikiIndex } from "../../wiki/index.ts";

export const readWikiNoteParameters = z.object({
  path: z
    .string()
    .min(1)
    .describe(
      "Exact relative path of the wiki note as listed in list_wiki_index (e.g. 'auth/sso.md')."
    ),
});

export type ReadWikiNoteArgs = z.infer<typeof readWikiNoteParameters>;

export function readWikiNoteHandler(
  args: ReadWikiNoteArgs,
  getIndex: () => WikiIndex
): string {
  const body = getIndex().readNote(args.path);
  if (body === null) {
    return `Note not found: ${args.path}. Use list_wiki_index() to see valid paths.`;
  }
  return body;
}

export function buildReadWikiNoteTool(getIndex: () => WikiIndex) {
  // `as never` works around a variance issue in @github/copilot-sdk's
  // defineTool generic — the handler return type doesn't unify with the
  // tool-registry's expected union. Mirror this in any new tool we add.
  return defineTool("read_wiki_note", {
    description:
      "Read the full markdown body of one wiki note. The path must match exactly " +
      "as shown in list_wiki_index (e.g. 'auth/sso.md'). Returns the body or " +
      "an error message if the path is wrong.",
    parameters: readWikiNoteParameters,
    handler: (args: ReadWikiNoteArgs) => readWikiNoteHandler(args, getIndex),
  } as never);
}

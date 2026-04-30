import { z } from "zod";
import { defineTool } from "@github/copilot-sdk";
import type { WikiIndex } from "../../wiki/index.ts";

export const listWikiIndexParameters = z.object({});

export type ListWikiIndexArgs = z.infer<typeof listWikiIndexParameters>;

export function listWikiIndexHandler(
  _args: ListWikiIndexArgs,
  getIndex: () => WikiIndex
): string {
  return getIndex().listIndex();
}

export function buildListWikiIndexTool(getIndex: () => WikiIndex) {
  // `as never` works around a variance issue in @github/copilot-sdk's
  // defineTool generic — the handler return type doesn't unify with the
  // tool-registry's expected union. Mirror this in any new tool we add.
  return defineTool("list_wiki_index", {
    description:
      "List the entire internal wiki catalog (one line per note: path, title, " +
      "one-line summary). Call this FIRST when the question may be domain-specific. " +
      "Then pick relevant paths and call read_wiki_note for each. Do NOT use for " +
      "general programming questions.",
    parameters: listWikiIndexParameters,
    handler: (args: ListWikiIndexArgs) => listWikiIndexHandler(args, getIndex),
  } as never);
}

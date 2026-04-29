import type { GitlabWebhook } from "./types.ts";

export type FilterResult = { reply: true } | { reply: false; reason: string };

export function shouldReply(ev: GitlabWebhook, botUsername: string): FilterResult {
  if (ev.user.username === botUsername) {
    return { reply: false, reason: "author_is_bot" };
  }

  if (ev.object_kind === "issue") {
    if (ev.object_attributes.action !== "open") {
      return { reply: false, reason: "issue_action_not_open" };
    }
    return { reply: true };
  }

  if (ev.object_kind === "note") {
    if (ev.object_attributes.noteable_type !== "Issue") {
      return { reply: false, reason: "note_not_on_issue" };
    }
    const mention = `@${botUsername}`;
    if (!ev.object_attributes.note.includes(mention)) {
      return { reply: false, reason: "no_bot_mention" };
    }
    return { reply: true };
  }

  return { reply: false, reason: "unknown_object_kind" };
}

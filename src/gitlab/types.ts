// Minimal subset of GitLab webhook payloads we care about.
// See: https://docs.gitlab.com/ee/user/project/integrations/webhook_events.html

export interface GitlabUser {
  username: string;
}

export interface IssueAttributes {
  id: number;
  iid: number;
  action: "open" | "update" | "close" | "reopen" | string;
  title: string;
  description: string;
  updated_at: string;
}

export interface NoteAttributes {
  id: number;
  noteable_type: "Issue" | "MergeRequest" | string;
  note: string;
  updated_at: string;
}

export interface IssueWebhook {
  object_kind: "issue";
  user: GitlabUser;
  project: { id: number };
  object_attributes: IssueAttributes;
}

export interface NoteWebhook {
  object_kind: "note";
  user: GitlabUser;
  project: { id: number };
  object_attributes: NoteAttributes;
  issue?: { iid: number; id: number };
}

export type GitlabWebhook = IssueWebhook | NoteWebhook;

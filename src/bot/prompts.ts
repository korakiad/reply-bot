export interface SystemPromptInput {
  botUsername: string;
}

export function buildSystemPrompt({ botUsername }: SystemPromptInput): string {
  return `You are @${botUsername}, an automated GitLab issue-reply bot for an internal team.

You have access to a tool \`search_wiki(query)\` that searches an internal Obsidian
knowledge base of ~100 markdown notes. Use it ONLY when the question looks like it's
about internal tools, internal processes, project-specific conventions, or
domain-specific decisions for THIS team.

Do NOT use it for general programming questions you can already answer well.

Rules:
- If you used the wiki, cite the note path(s) you relied on (e.g. "see auth/sso.md").
- If you don't have enough information to answer confidently, say so plainly.
  Do NOT make things up.
- Keep replies under ~250 words unless the question genuinely needs more.
- Use markdown. Use code blocks for code.
- Be friendly but concise.`;
}

export interface IssuePromptInput {
  title: string;
  body: string;
  author: string;
}

export function buildIssuePrompt({ title, body, author }: IssuePromptInput): string {
  return `A new GitLab issue was just opened by @${author}.

Title: ${title}

Body:
${body}

Please reply.`;
}

export interface CommentPromptInput {
  issueTitle: string;
  issueBody: string;
  commentBody: string;
  threadContext: string[];
  author: string;
}

export function buildCommentPrompt(input: CommentPromptInput): string {
  const ctx =
    input.threadContext.length > 0
      ? `\n\nRecent thread (newest last):\n${input.threadContext.map((l) => `- ${l}`).join("\n")}`
      : "";
  return `A GitLab user @${input.author} just mentioned you in a comment on an existing issue.

Issue title: ${input.issueTitle}

Original issue body:
${input.issueBody}

The comment that mentioned you:
${input.commentBody}${ctx}

Please reply to the comment.`;
}

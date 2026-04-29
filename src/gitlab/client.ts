// Bun's `typeof fetch` includes a `.preconnect` static, which a plain
// async function literal can't provide. The client only ever calls the
// function form, so we type fetchImpl structurally instead.
export type FetchLike = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

export interface GitlabClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: FetchLike;
  /** Returns delay in ms for the (zero-indexed) attempt. Default: exp backoff. */
  retryDelayMs?: (attempt: number) => number;
  maxRetries?: number;
}

export interface IssueNote {
  id: number;
  body?: string;
  author?: { username: string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEFAULT_DELAY = (a: number) => 1000 * Math.pow(2, a);

export interface GitlabClient {
  postIssueNote(projectId: number, issueIid: number, body: string): Promise<IssueNote>;
  listIssueNotes(projectId: number, issueIid: number): Promise<IssueNote[]>;
}

export function createGitlabClient(opts: GitlabClientOptions): GitlabClient {
  const fetchImpl: FetchLike = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const delay = opts.retryDelayMs ?? DEFAULT_DELAY;
  const maxRetries = opts.maxRetries ?? 3;

  async function call(
    method: "GET" | "POST",
    path: string,
    body?: unknown
  ): Promise<unknown> {
    const url = `${opts.baseUrl}${path}`;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetchImpl(url, {
        method,
        headers: {
          "PRIVATE-TOKEN": opts.token,
          "Content-Type": "application/json",
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (res.ok) return res.json();
      if (res.status >= 500 && attempt < maxRetries) {
        lastErr = new Error(`gitlab ${res.status}`);
        await sleep(delay(attempt));
        continue;
      }
      throw new Error(`gitlab ${res.status}: ${await res.text()}`);
    }
    throw lastErr ?? new Error("gitlab retries exhausted");
  }

  return {
    async postIssueNote(projectId, issueIid, body) {
      return call(
        "POST",
        `/api/v4/projects/${projectId}/issues/${issueIid}/notes`,
        { body }
      ) as Promise<IssueNote>;
    },
    async listIssueNotes(projectId, issueIid) {
      return call(
        "GET",
        `/api/v4/projects/${projectId}/issues/${issueIid}/notes?per_page=20&order_by=created_at&sort=desc`
      ) as Promise<IssueNote[]>;
    },
  };
}

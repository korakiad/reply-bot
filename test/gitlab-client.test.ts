import { describe, expect, it } from "bun:test";
import { createGitlabClient, type FetchLike } from "../src/gitlab/client.ts";

describe("gitlab client", () => {
  it("posts a note to the correct URL with auth", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch: FetchLike = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ id: 99 }), { status: 201 });
    };

    const c = createGitlabClient({
      baseUrl: "http://gitlab.local",
      token: "glpat-x",
      fetchImpl: fakeFetch,
    });
    const res = await c.postIssueNote(7, 12, "hello");
    expect(res.id).toBe(99);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://gitlab.local/api/v4/projects/7/issues/12/notes");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["PRIVATE-TOKEN"]).toBe("glpat-x");
  });

  it("retries on 5xx and eventually succeeds", async () => {
    let attempts = 0;
    const fakeFetch: FetchLike = async () => {
      attempts++;
      if (attempts < 3) return new Response("err", { status: 503 });
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    };
    const c = createGitlabClient({
      baseUrl: "http://gitlab.local",
      token: "t",
      fetchImpl: fakeFetch,
      retryDelayMs: () => 0,
    });
    const res = await c.postIssueNote(1, 1, "x");
    expect(res.id).toBe(1);
    expect(attempts).toBe(3);
  });

  it("throws on 4xx without retry", async () => {
    let attempts = 0;
    const fakeFetch: FetchLike = async () => {
      attempts++;
      return new Response("nope", { status: 401 });
    };
    const c = createGitlabClient({
      baseUrl: "http://gitlab.local",
      token: "t",
      fetchImpl: fakeFetch,
    });
    await expect(c.postIssueNote(1, 1, "x")).rejects.toThrow(/401/);
    expect(attempts).toBe(1);
  });
});

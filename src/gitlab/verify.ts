import { timingSafeEqual } from "node:crypto";

export function verifyGitlabToken(
  received: string | undefined,
  expected: string
): boolean {
  if (!received || !expected) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

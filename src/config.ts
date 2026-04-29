import { z } from "zod";

const schema = z.object({
  GITLAB_BASE_URL: z.string().url(),
  GITLAB_TOKEN: z.string().min(1),
  GITLAB_BOT_USERNAME: z.string().min(1),
  GITLAB_WEBHOOK_SECRET: z.string().min(16),
  VAULT_PATH: z.string().min(1),
  COPILOT_MODEL: z.string().default("claude-sonnet-4.5"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  BOT_DRY_RUN: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  MAX_CONCURRENT_SESSIONS: z.coerce.number().int().positive().default(5),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}

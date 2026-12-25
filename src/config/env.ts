import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const optionalUrlOrEmpty = z
  .string()
  .optional()
  .transform((v) => {
    const trimmed = v?.trim();
    return trimmed ? trimmed : undefined;
  });

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: optionalUrlOrEmpty,
  REDIS_URL: optionalUrlOrEmpty,
  DB_PATH: z.string().min(1).default("./data/tomato-live.db"),
  JWT_SECRET: z.string().min(8).default("dev-only-jwt-secret-change-me"),
  JWT_EXPIRES_IN: z.string().min(1).default("24h"),
  ENABLE_EVAL_HOOKS: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default("whsec_aiopen_r2_test"),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_OFFER_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  RIDER_OFFLINE_AFTER_SECONDS: z.coerce.number().int().positive().default(60),
  DEFAULT_RIDER_CAPACITY: z.coerce.number().int().min(1).default(2),
  RATE_LIMIT_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(3000),
  OPENAI_API_KEY: optionalUrlOrEmpty,
  GEMINI_API_KEY: optionalUrlOrEmpty,
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(overrides: Partial<Record<string, string>> = {}): AppConfig {
  const merged = { ...process.env, ...overrides };
  const parsed = envSchema.safeParse(merged);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

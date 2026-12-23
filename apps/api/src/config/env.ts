import { z } from "zod";

/** Blank values in .env (e.g. "DATABASE_URL_DIRECT=") count as "not set". */
const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(blankToUndefined, schema.optional());

export const envSchema = z.object({
  DATABASE_URL: z.preprocess(
    blankToUndefined,
    z.string({ error: "DATABASE_URL is required (Neon pooled connection string, see .env.example)" }).min(1),
  ),
  DATABASE_URL_DIRECT: optional(z.string()),
  GEMINI_API_KEY: optional(z.string()),
  PORT: z.preprocess(blankToUndefined, z.coerce.number().int().positive().default(8080)),
  CORS_ORIGINS: z.preprocess(blankToUndefined, z.string().default("http://localhost:5173")),
  /** simulated minutes per real minute: 6 makes a 36-minute delivery take 6 real minutes */
  SIM_TIME_SCALE: z.preprocess(blankToUndefined, z.coerce.number().min(1).max(600).default(6)),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "env"}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${problems.join("\n")}`);
  }
  return parsed.data;
}

/** Host part of a connection string, safe to print (never print the full URL). */
export function describeDbHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "(unparseable url)";
  }
}

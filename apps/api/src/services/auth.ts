import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import {
  EVAL_TOKEN_TTL_DAYS,
  SESSION_TTL_DAYS,
  normalizeAllergens,
  normalizeCity,
  normalizeDiet,
  type Allergen,
  type TokenKind,
} from "@twiggy/shared";
import type { Db } from "../db/client.js";
import { apiTokens, carts, cities, profiles, users } from "../db/schema.js";
import { AppError, isUniqueViolation } from "../errors.js";
import { DUMMY_PASSWORD_HASH, generateToken, hashPassword, hashToken, verifyPassword } from "../lib/crypto.js";
import type { EvalTokenInput, LoginInput, ProfileInput, SignupInput, UpdateProfileInput } from "../schemas.js";
import { loadUserCtx, type DbLike } from "./context.js";

const DAY_MS = 86_400_000;

export interface IssuedToken {
  token: string;
  token_id: string;
  token_prefix: string;
  kind: TokenKind;
  expires_at: string | null;
}

/** Creates a bearer token. The raw value is returned ONCE; only its hash is stored. */
export async function issueToken(
  db: DbLike,
  userId: string,
  kind: TokenKind,
  opts: { label?: string; ttlDays?: number | null } = {},
): Promise<IssuedToken> {
  const t = generateToken(kind);
  const expiresAt = opts.ttlDays ? new Date(Date.now() + opts.ttlDays * DAY_MS) : null;
  const [row] = await db
    .insert(apiTokens)
    .values({ userId, kind, tokenHash: t.hash, tokenPrefix: t.prefix, label: opts.label, expiresAt })
    .returning({ id: apiTokens.id });
  return { token: t.raw, token_id: row!.id, token_prefix: t.prefix, kind, expires_at: expiresAt?.toISOString() ?? null };
}

export interface AuthIdentity {
  userId: string;
  tokenId: string;
  kind: TokenKind;
}

/** Resolves a bearer token to a user, or null. Revoked and expired tokens never authenticate. */
export async function authenticateToken(db: Db, raw: string): Promise<AuthIdentity | null> {
  if (!raw.startsWith("twg_")) return null;
  const now = new Date();
  const [row] = await db
    .select({ id: apiTokens.id, userId: apiTokens.userId, kind: apiTokens.kind, lastUsedAt: apiTokens.lastUsedAt })
    .from(apiTokens)
    .where(
      and(
        eq(apiTokens.tokenHash, hashToken(raw)),
        isNull(apiTokens.revokedAt),
        or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, now)),
      ),
    );
  if (!row) return null;
  // touch at most once a minute, so a busy client does not write on every request
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > 60_000) {
    await db.update(apiTokens).set({ lastUsedAt: now }).where(eq(apiTokens.id, row.id));
  }
  return { userId: row.userId, tokenId: row.id, kind: row.kind };
}

export async function revokeToken(db: Db, userId: string, tokenId: string): Promise<boolean> {
  const res = await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)))
    .returning({ id: apiTokens.id });
  return res.length > 0;
}

export async function listMcpTokens(db: Db, userId: string) {
  const rows = await db
    .select()
    .from(apiTokens)
    .where(and(eq(apiTokens.userId, userId), eq(apiTokens.kind, "mcp"), isNull(apiTokens.revokedAt)))
    .orderBy(desc(apiTokens.createdAt));
  return rows.map((r) => ({
    token_id: r.id,
    token_prefix: r.tokenPrefix,
    label: r.label,
    created_at: r.createdAt.toISOString(),
    last_used_at: r.lastUsedAt?.toISOString() ?? null,
  }));
}

// ---------------------------------------------------------------- profile helpers
/** Validates free-text profile values against the fixed vocabulary; refuses to guess about allergies. */
function resolveProfile(input: { diet: string; allergens: readonly string[]; city: string }) {
  const diet = normalizeDiet(input.diet);
  if (!diet) throw new AppError("VALIDATION", `Unknown diet "${input.diet}".`, { hint: "Use veg, eggetarian, jain or nonveg." });
  const { allergens, unknown } = normalizeAllergens(input.allergens);
  if (unknown.length > 0) {
    throw new AppError("VALIDATION", `Unknown allergen(s): ${unknown.join(", ")}.`, {
      hint: "Supported allergens: dairy, gluten, soy, peanut, tree_nut, egg, shellfish.",
    });
  }
  const city = normalizeCity(input.city);
  if (!city) {
    throw new AppError("VALIDATION", `We do not deliver in "${input.city}".`, {
      hint: "Cities: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune.",
    });
  }
  return { diet, allergens: allergens as Allergen[], city };
}

export async function getProfile(db: Db, userId: string) {
  const ctx = await loadUserCtx(db, userId);
  return {
    user_id: ctx.userId,
    name: ctx.name,
    email: ctx.email,
    diet: ctx.diet,
    allergens: ctx.allergens,
    city: ctx.city,
    address_line: ctx.addressLine,
    lat: ctx.lat,
    lng: ctx.lng,
    budget: ctx.budget,
  };
}

export async function updateProfile(db: Db, userId: string, input: UpdateProfileInput) {
  const current = await loadUserCtx(db, userId);
  const merged = resolveProfile({
    diet: input.diet ?? current.diet,
    allergens: input.allergens ?? current.allergens,
    city: input.city ?? current.city,
  });
  const cityChanged = merged.city !== current.city;
  const [centre] = await db.select().from(cities).where(eq(cities.name, merged.city));

  await db
    .update(profiles)
    .set({
      diet: merged.diet,
      allergens: merged.allergens,
      city: merged.city,
      addressLine: input.address_line ?? (cityChanged ? null : current.addressLine),
      // moving city without a new pin: fall back to the new city's centre
      lat: input.lat ?? (cityChanged ? centre?.centerLat ?? null : undefined),
      lng: input.lng ?? (cityChanged ? centre?.centerLng ?? null : undefined),
      budget: input.budget ?? current.budget,
      updatedAt: new Date(),
    })
    .where(eq(profiles.userId, userId));
  return getProfile(db, userId);
}

// ---------------------------------------------------------------- accounts
export async function signup(db: Db, input: SignupInput) {
  const p = resolveProfile(input.profile);
  const passwordHash = await hashPassword(input.password);
  try {
    return await db.transaction(async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({ email: input.email, name: input.name, passwordHash })
        .returning({ id: users.id });
      await tx.insert(profiles).values({
        userId: user!.id,
        diet: p.diet,
        allergens: p.allergens,
        city: p.city,
        addressLine: input.profile.address_line ?? null,
        lat: input.profile.lat ?? null,
        lng: input.profile.lng ?? null,
        budget: input.profile.budget ?? 500,
      });
      await tx.insert(carts).values({ userId: user!.id });
      const session = await issueToken(tx, user!.id, "session", { label: "web", ttlDays: SESSION_TTL_DAYS });
      return { user_id: user!.id, session };
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError("CONFLICT", "An account with this email already exists.", { hint: "Log in instead." });
    throw err;
  }
}

export async function login(db: Db, input: LoginInput) {
  const [user] = await db
    .select({ id: users.id, passwordHash: users.passwordHash })
    .from(users)
    .where(sql`lower(${users.email}) = ${input.email.toLowerCase()}`);
  // always run a password check so response time does not reveal which emails exist
  const ok = await verifyPassword(input.password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
  if (!user || !user.passwordHash || !ok) throw new AppError("UNAUTHENTICATED", "Wrong email or password.");
  const session = await issueToken(db, user.id, "session", { label: "web", ttlDays: SESSION_TTL_DAYS });
  return { user_id: user.id, session };
}

/**
 * Contract used by the organisers' automated tests: a fresh isolated user with exactly this profile and a
 * token usable as the MCP bearer token. Their profile has no street address, so we deliver to the city centre.
 */
export async function createEvalUser(db: Db, input: EvalTokenInput) {
  const p = resolveProfile({ diet: input.diet, allergens: input.allergens, city: input.city });
  const suffix = crypto.randomUUID();
  return db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({ email: `eval-${suffix}@eval.twiggy.local`, name: "Eval user", isEval: true })
      .returning({ id: users.id });
    await tx.insert(profiles).values({
      userId: user!.id,
      diet: p.diet,
      allergens: p.allergens,
      city: p.city,
      budget: input.budget,
    });
    await tx.insert(carts).values({ userId: user!.id });
    const issued = await issueToken(tx, user!.id, "eval", { label: "eval", ttlDays: EVAL_TOKEN_TTL_DAYS });
    return { user_id: user!.id, token: issued.token, expires_at: issued.expires_at };
  });
}

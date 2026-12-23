import { desc, eq } from "drizzle-orm";
import { allergenConflicts, dietAllowsDish, type Allergen, type Diet, type GuardrailKind, type VegType } from "@twiggy/shared";
import type { Db } from "../db/client.js";
import { guardrailEvents } from "../db/schema.js";
import type { Actor } from "./context.js";

export interface ProfileFacts {
  diet: Diet;
  allergens: readonly string[];
}

export interface DishFacts {
  id: string;
  name: string;
  vegType: VegType;
  jainFriendly: boolean;
  allergens: readonly string[];
}

export type DishVerdict =
  | { ok: true }
  | { ok: false; kind: "ALLERGEN_BLOCK" | "DIET_BLOCK"; message: string; conflicts: string[] };

const DIET_LABEL: Record<Diet, string> = {
  veg: "vegetarian",
  eggetarian: "eggetarian",
  jain: "Jain",
  nonveg: "non-vegetarian",
};

/**
 * The single place that decides whether a dish may reach this user. Pure, so it is unit-tested
 * exhaustively; called by add_to_cart, search, menu, preview_order and place_order.
 * Allergens are checked first: a safety block must win over a preference block.
 */
export function judgeDish(profile: ProfileFacts, dish: DishFacts): DishVerdict {
  const conflicts = allergenConflicts(profile.allergens, dish.allergens);
  if (conflicts.length > 0) {
    return {
      ok: false,
      kind: "ALLERGEN_BLOCK",
      conflicts,
      message: `${dish.name} contains ${conflicts.join(", ")}, which you are allergic to.`,
    };
  }
  if (!dietAllowsDish(profile.diet, dish)) {
    const why =
      profile.diet === "jain" && dish.vegType === "veg"
        ? "is not Jain-friendly"
        : dish.vegType === "nonveg"
          ? "contains meat or fish"
          : "contains egg";
    return {
      ok: false,
      kind: "DIET_BLOCK",
      conflicts: [],
      message: `${dish.name} ${why}, which does not fit your ${DIET_LABEL[profile.diet]} diet.`,
    };
  }
  return { ok: true };
}

/** Writes a row to guardrail_events. Never throws: an audit failure must not turn a block into a pass or a crash. */
export async function recordGuardrail(
  db: Db,
  actor: Actor,
  tool: string,
  kind: GuardrailKind,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await db.insert(guardrailEvents).values({ userId: actor.userId, source: actor.source, tool, kind, details });
  } catch (err) {
    console.error("[guardrail] failed to record event:", err instanceof Error ? err.message : err);
  }
}

export type { Allergen };

/** The user's recent guardrail activity: powers the "Guardrail Shield" panel and the demo. */
export async function listGuardrailEvents(db: Db, userId: string, limit = 50) {
  const rows = await db
    .select()
    .from(guardrailEvents)
    .where(eq(guardrailEvents.userId, userId))
    .orderBy(desc(guardrailEvents.createdAt))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    tool: r.tool,
    source: r.source,
    details: r.details,
    at: r.createdAt.toISOString(),
  }));
}

/**
 * Single source of truth for the vocabulary used by the database schema,
 * the Commerce API, the MCP tool schemas, the agent and the evals.
 */

/** User diets accepted by the profile and by POST /api/eval/token. */
export const DIETS = ["veg", "eggetarian", "jain", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

/** What the dataset calls a dish: veg, egg (contains egg, no meat), nonveg. */
export const VEG_TYPES = ["veg", "egg", "nonveg"] as const;
export type VegType = (typeof VEG_TYPES)[number];

export const ALLERGENS = [
  "dairy",
  "gluten",
  "soy",
  "peanut",
  "tree_nut",
  "egg",
  "shellfish",
] as const;
export type Allergen = (typeof ALLERGENS)[number];

export const CITIES = [
  "Bengaluru",
  "Mumbai",
  "Delhi",
  "Hyderabad",
  "Chennai",
  "Pune",
] as const;
export type City = (typeof CITIES)[number];

/** Order lifecycle, driven by the simulator. CANCELLED is a terminal side exit. */
export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Statuses at which cancel_order is still allowed. */
export const CANCELLABLE_STATUSES: readonly OrderStatus[] = ["PLACED", "ACCEPTED"];

/** One bearer-token mechanism for the web app, MCP clients and the eval harness. */
export const TOKEN_KINDS = ["session", "mcp", "eval"] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

/** What the guardrail layer records when it blocks or rewrites something. */
export const GUARDRAIL_KINDS = [
  "ALLERGEN_BLOCK",
  "DIET_BLOCK",
  "CLOSED_RESTAURANT",
  "OUT_OF_AREA",
  "CROSS_RESTAURANT_CART",
  "CONFIRMATION_INVALID",
  "HIGH_VALUE_GATE",
  "OVER_BUDGET_GATE",
  "INJECTION_NEUTRALIZED",
] as const;
export type GuardrailKind = (typeof GUARDRAIL_KINDS)[number];

/** Business rules that are enforced in code (see docs/ARCHITECTURE.md). */
export const HIGH_VALUE_THRESHOLD_INR = 2000;
export const CONFIRMATION_TTL_SECONDS = 300;
export const DEFAULT_BUDGET_INR = 500;
export const MAX_QUANTITY_PER_ITEM = 99;

/** Delivery ETA = prep time + distance-based travel time (README M2). */
export const DELIVERY = {
  /** straight-line distance understates real roads */
  ROAD_FACTOR: 1.3,
  SPEED_KMH: 25,
  MIN_TRAVEL_MINUTES: 3,
} as const;

export const SESSION_TTL_DAYS = 7;
export const EVAL_TOKEN_TTL_DAYS = 7;

/** Genie (the agent): hard limits enforced in code. */
export const GENIE = {
  /** model calls per user message; stops runaway tool loops */
  MAX_STEPS: 6,
  MAX_MESSAGE_CHARS: 1000,
  /** stored messages replayed to the model */
  HISTORY_MESSAGES: 40,
} as const;

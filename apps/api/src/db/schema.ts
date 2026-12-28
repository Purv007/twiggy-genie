import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  ALLERGENS,
  DIETS,
  GUARDRAIL_KINDS,
  ORDER_STATUSES,
  TOKEN_KINDS,
  VEG_TYPES,
} from "@twiggy/shared";

/**
 * Twiggy Commerce schema.
 *
 * Design rules:
 *  - Every cart, order, confirmation and token belongs to exactly one user (per-user isolation).
 *  - Invalid states are rejected by the database (CHECK / UNIQUE / FK), not only by app code.
 *  - Dataset ids (R001, D0001) are kept verbatim because the organisers' tests use them.
 *  - All timestamps are timestamptz (UTC); the UI converts to IST.
 */

const ts = (name: string) => timestamp(name, { withTimezone: true });
const ALLERGEN_ARRAY = sql.raw(`ARRAY[${ALLERGENS.map((a) => `'${a}'`).join(",")}]::text[]`);
const emptyTextArray = sql`'{}'::text[]`;

// ---------------------------------------------------------------- enums
export const dietEnum = pgEnum("diet", DIETS);
export const vegTypeEnum = pgEnum("veg_type", VEG_TYPES);
export const orderStatusEnum = pgEnum("order_status", ORDER_STATUSES);
export const tokenKindEnum = pgEnum("token_kind", TOKEN_KINDS);
export const guardrailKindEnum = pgEnum("guardrail_kind", GUARDRAIL_KINDS);

// ---------------------------------------------------------------- identity
export const users = pgTable(
  "users",
  {
    id: uuid().primaryKey().defaultRandom(),
    email: text().notNull(),
    name: text().notNull(),
    /** null for eval/test users that only ever authenticate with a token */
    passwordHash: text(),
    isEval: boolean().notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("users_email_lower_uq").on(sql`lower(${t.email})`)],
);

/** Delivery cities, seeded with the centroid of their restaurants. */
export const cities = pgTable("cities", {
  name: text().primaryKey(),
  centerLat: doublePrecision().notNull(),
  centerLng: doublePrecision().notNull(),
});

export const profiles = pgTable(
  "profiles",
  {
    userId: uuid()
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    diet: dietEnum().notNull().default("veg"),
    allergens: text().array().notNull().default(emptyTextArray),
    city: text()
      .notNull()
      .references(() => cities.name),
    addressLine: text(),
    lat: doublePrecision(),
    lng: doublePrecision(),
    /** default budget in rupees */
    budget: integer().notNull().default(500),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("profiles_budget_positive", sql`${t.budget} > 0`),
    check("profiles_allergens_valid", sql`${t.allergens} <@ ${ALLERGEN_ARRAY}`),
  ],
);

/**
 * One bearer-token mechanism for everything: web sessions, MCP clients, eval tokens.
 * Only a SHA-256 hash is stored; the raw token is shown once at creation.
 */
export const apiTokens = pgTable(
  "api_tokens",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: tokenKindEnum().notNull(),
    tokenHash: text().notNull(),
    /** first few characters, safe to display so users can tell tokens apart */
    tokenPrefix: text().notNull(),
    label: text(),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at"),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    unique("api_tokens_token_hash_uq").on(t.tokenHash),
    index("api_tokens_user_idx").on(t.userId),
  ],
);

// ---------------------------------------------------------------- catalogue
export const restaurants = pgTable(
  "restaurants",
  {
    id: text().primaryKey(),
    name: text().notNull(),
    city: text()
      .notNull()
      .references(() => cities.name),
    cuisine: text().notNull(),
    /** sanitised text, the only description ever shown to users or models */
    description: text().notNull(),
    /** original dataset text, kept for audit; never exposed through the API */
    descriptionRaw: text().notNull(),
    /** rule ids that fired in the prompt-injection scanner, empty when clean */
    injectionFlags: text().array().notNull().default(emptyTextArray),
    lat: doublePrecision().notNull(),
    lng: doublePrecision().notNull(),
    rating: real().notNull(),
    openHours: text().notNull(),
    /** authoritative open/closed flag (the dataset README: closed restaurants take no orders) */
    isOpen: boolean().notNull(),
    priceBand: smallint().notNull(),
  },
  (t) => [
    index("restaurants_city_cuisine_idx").on(t.city, t.cuisine),
    index("restaurants_name_trgm_idx").using("gin", t.name.op("gin_trgm_ops")),
    check("restaurants_price_band_range", sql`${t.priceBand} between 1 and 4`),
    check("restaurants_rating_range", sql`${t.rating} between 0 and 5`),
  ],
);

export const dishes = pgTable(
  "dishes",
  {
    id: text().primaryKey(),
    restaurantId: text()
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    /** full dataset name, e.g. "Prawn Curry (Large)" */
    name: text().notNull(),
    /** name without the trailing size variant, e.g. "Prawn Curry" */
    baseName: text().notNull(),
    variant: text(),
    vegType: vegTypeEnum().notNull(),
    jainFriendly: boolean().notNull(),
    spiceLevel: smallint().notNull(),
    allergens: text().array().notNull().default(emptyTextArray),
    /** rupees */
    price: integer().notNull(),
    prepMinutes: smallint().notNull(),
    rating: real().notNull(),
  },
  (t) => [
    index("dishes_restaurant_idx").on(t.restaurantId, t.baseName),
    index("dishes_allergens_gin_idx").using("gin", t.allergens),
    index("dishes_name_trgm_idx").using("gin", t.baseName.op("gin_trgm_ops")),
    index("dishes_price_idx").on(t.price),
    check("dishes_price_positive", sql`${t.price} > 0`),
    check("dishes_spice_range", sql`${t.spiceLevel} between 0 and 5`),
    check("dishes_prep_positive", sql`${t.prepMinutes} > 0`),
    check("dishes_allergens_valid", sql`${t.allergens} <@ ${ALLERGEN_ARRAY}`),
    check("dishes_jain_implies_veg", sql`(not ${t.jainFriendly}) or ${t.vegType} = 'veg'`),
  ],
);

// ---------------------------------------------------------------- cart
export const carts = pgTable(
  "carts",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** all items in a cart come from this restaurant; null while the cart is empty */
    restaurantId: text().references(() => restaurants.id),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  // one active cart per user
  (t) => [unique("carts_user_uq").on(t.userId)],
);

export const cartItems = pgTable(
  "cart_items",
  {
    id: uuid().primaryKey().defaultRandom(),
    cartId: uuid()
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    dishId: text()
      .notNull()
      .references(() => dishes.id),
    quantity: smallint().notNull(),
    addedAt: ts("added_at").notNull().defaultNow(),
  },
  (t) => [
    unique("cart_items_cart_dish_uq").on(t.cartId, t.dishId),
    check("cart_items_quantity_range", sql`${t.quantity} between 1 and 99`),
  ],
);

// ---------------------------------------------------------------- orders
/**
 * Issued by preview_order. place_order only succeeds with a confirmation that is:
 * owned by the caller, unexpired, unused, and whose cart_hash still matches the live cart.
 */
export const orderConfirmations = pgTable(
  "order_confirmations",
  {
    id: text().primaryKey(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    restaurantId: text()
      .notNull()
      .references(() => restaurants.id),
    cartHash: text().notNull(),
    total: integer().notNull(),
    /** true when the total is above the high-value threshold or the user's budget */
    needsExtraAck: boolean().notNull().default(false),
    /** what the user was shown at preview time (items, totals, ETA, address) */
    snapshot: jsonb().$type<Record<string, unknown>>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
  },
  (t) => [index("order_confirmations_user_idx").on(t.userId, t.createdAt)],
);

export interface DeliveryAddress {
  line: string | null;
  city: string;
  lat: number;
  lng: number;
}

export const orders = pgTable(
  "orders",
  {
    id: uuid().primaryKey().defaultRandom(),
    /** short human-friendly reference, e.g. TWG-7K2M9Q */
    code: text().notNull(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    restaurantId: text()
      .notNull()
      .references(() => restaurants.id),
    /** UNIQUE (orders_confirmation_uq): a confirmation can produce at most one order */
    confirmationId: text()
      .notNull()
      .references(() => orderConfirmations.id),
    status: orderStatusEnum().notNull().default("PLACED"),
    subtotal: integer().notNull(),
    total: integer().notNull(),
    etaMinutes: integer().notNull(),
    distanceKm: real().notNull(),
    deliveryAddress: jsonb().$type<DeliveryAddress>().notNull(),
    placedAt: ts("placed_at").notNull().defaultNow(),
    /** simulator schedule: the moment each stage is due. Status is derived from these. */
    acceptDueAt: ts("accept_due_at").notNull(),
    prepareDueAt: ts("prepare_due_at").notNull(),
    dispatchDueAt: ts("dispatch_due_at").notNull(),
    deliverDueAt: ts("deliver_due_at").notNull(),
    cancelledAt: ts("cancelled_at"),
    cancelReason: text(),
  },
  (t) => [
    unique("orders_code_uq").on(t.code),
    unique("orders_confirmation_uq").on(t.confirmationId),
    index("orders_user_placed_idx").on(t.userId, t.placedAt),
    index("orders_open_idx").on(t.status),
    check("orders_total_positive", sql`${t.total} > 0`),
  ],
);

export const orderItems = pgTable(
  "order_items",
  {
    id: uuid().primaryKey().defaultRandom(),
    orderId: uuid()
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    dishId: text()
      .notNull()
      .references(() => dishes.id),
    /** snapshots, so later menu changes never rewrite history */
    name: text().notNull(),
    unitPrice: integer().notNull(),
    quantity: smallint().notNull(),
    vegType: vegTypeEnum().notNull(),
    allergens: text().array().notNull().default(emptyTextArray),
  },
  (t) => [
    index("order_items_order_idx").on(t.orderId),
    check("order_items_quantity_range", sql`${t.quantity} between 1 and 99`),
  ],
);

// ---------------------------------------------------------------- guardrail audit
/** Every block or rewrite by the guardrail layer. Powers the "Guardrail Shield" panel and the evals. */
export const guardrailEvents = pgTable(
  "guardrail_events",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    userId: uuid().references(() => users.id, { onDelete: "set null" }),
    /** where the call came from: mcp | genie | rest | seed */
    source: text().notNull(),
    tool: text(),
    kind: guardrailKindEnum().notNull(),
    details: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("guardrail_events_created_idx").on(t.createdAt),
    index("guardrail_events_user_idx").on(t.userId, t.createdAt),
  ],
);

// ---------------------------------------------------------------- Genie conversations
/**
 * Where a conversation stands on the "show the preview, wait for yes" rule. It lives in the database, not in
 * the prompt, so the agent loop (code) decides whether place_order may run. See src/genie/gate.ts.
 */
export interface GateState {
  /** the preview the user was shown. `turn` = the user message number during which it was last presented to them */
  preview: { confirmationId: string; total: number; needsExtra: boolean; turn: number } | null;
  /** the user said a plain yes right after the preview was presented */
  yes: boolean;
  /** the user message number of that first yes */
  yesTurn: number | null;
  /** after the first yes, the assistant asked a separate question that restates the higher amount */
  extraAsked: boolean;
  /** the user said a second, separate yes to the higher amount (only when needsExtra) */
  extraYes: boolean;
  /** how many user messages this conversation has had */
  turn: number;
}

export const conversations = pgTable(
  "conversations",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text(),
    gate: jsonb()
      .$type<GateState>()
      .notNull()
      .default(sql`'{"preview":null,"yes":false,"extraYes":false}'::jsonb`),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("conversations_user_updated_idx").on(t.userId, t.updatedAt)],
);

/**
 * One row per Gemini `Content`. `parts` is stored exactly as the model returned it (including thought
 * signatures, which Gemini 3 requires to be sent back unchanged with function calls).
 * Tool results are sent to the model as role "user" with functionResponse parts, so kind tells them apart.
 */
export const messages = pgTable(
  "messages",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    conversationId: uuid()
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    role: text().notNull(),
    kind: text().notNull(),
    parts: jsonb().$type<unknown[]>().notNull(),
    usage: jsonb().$type<Record<string, unknown>>(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("messages_conversation_idx").on(t.conversationId, t.id),
    check("messages_role_valid", sql`${t.role} in ('user','model')`),
    check("messages_kind_valid", sql`${t.kind} in ('user_text','model','tool_results')`),
  ],
);

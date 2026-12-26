/**
 * Every failure the business layer can produce. Codes are stable strings because an AI client reads them:
 * the `hint` says what to do next, `details` carries structured data such as safe alternatives.
 */
export type ErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_FOUND"
  | "VALIDATION"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "ALLERGEN_BLOCK"
  | "DIET_BLOCK"
  | "RESTAURANT_CLOSED"
  | "OUT_OF_AREA"
  | "CROSS_RESTAURANT_CART"
  | "CART_EMPTY"
  | "CONFIRMATION_INVALID"
  | "EXTRA_ACK_REQUIRED"
  | "ORDER_NOT_CANCELLABLE"
  | "GENIE_UNAVAILABLE"
  | "INTERNAL";

export const HTTP_STATUS: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401,
  NOT_FOUND: 404,
  VALIDATION: 400,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  ALLERGEN_BLOCK: 422,
  DIET_BLOCK: 422,
  RESTAURANT_CLOSED: 422,
  OUT_OF_AREA: 422,
  CROSS_RESTAURANT_CART: 409,
  CART_EMPTY: 422,
  CONFIRMATION_INVALID: 422,
  EXTRA_ACK_REQUIRED: 422,
  ORDER_NOT_CANCELLABLE: 409,
  GENIE_UNAVAILABLE: 503,
  INTERNAL: 500,
};

export interface AppErrorOptions {
  hint?: string;
  details?: Record<string, unknown>;
}

export class AppError extends Error {
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    readonly code: ErrorCode,
    message: string,
    options: AppErrorOptions = {},
  ) {
    super(message);
    this.name = "AppError";
    this.hint = options.hint;
    this.details = options.details;
  }

  get status(): number {
    return HTTP_STATUS[this.code];
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, hint: this.hint, details: this.details } };
  }
}

/** Postgres unique-violation (23505), looking through Drizzle's error wrapper. */
export function isUniqueViolation(err: unknown): boolean {
  let cur: unknown = err;
  while (cur && typeof cur === "object") {
    if ((cur as { code?: string }).code === "23505") return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

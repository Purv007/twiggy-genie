import { randomBytes, randomInt } from "node:crypto";

/** Opaque, unguessable, single-use. 128 random bits. */
export function newConfirmationId(): string {
  return `cf_${randomBytes(16).toString("base64url")}`;
}

// no 0/O/1/I so codes survive being read aloud
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

/** Human-friendly order reference, e.g. TWG-7K2M9Q */
export function newOrderCode(): string {
  let code = "";
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `TWG-${code}`;
}

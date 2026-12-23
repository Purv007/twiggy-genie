import { describe, expect, it } from "vitest";
import { generateToken, hashPassword, hashToken, verifyPassword } from "../src/lib/crypto.js";
import { newConfirmationId, newOrderCode } from "../src/lib/ids.js";

describe("passwords", () => {
  it("verifies the right password and rejects wrong ones", async () => {
    const h = await hashPassword("correct horse battery");
    expect(h.startsWith("scrypt$")).toBe(true);
    expect(await verifyPassword("correct horse battery", h)).toBe(true);
    expect(await verifyPassword("correct horse batterz", h)).toBe(false);
  });
  it("salts: the same password hashes differently each time", async () => {
    expect(await hashPassword("same")).not.toBe(await hashPassword("same"));
  });
  it("rejects malformed stored hashes instead of throwing", async () => {
    expect(await verifyPassword("x", "garbage")).toBe(false);
    expect(await verifyPassword("x", "md5$1$2$3$4$5")).toBe(false);
  });
});

describe("tokens and ids", () => {
  it("tokens are unique, typed by prefix, and stored only as a hash", () => {
    const a = generateToken("mcp");
    const b = generateToken("mcp");
    expect(a.raw).not.toBe(b.raw);
    expect(a.raw.startsWith("twg_m_")).toBe(true);
    expect(generateToken("eval").raw.startsWith("twg_e_")).toBe(true);
    expect(a.hash).toBe(hashToken(a.raw));
    expect(a.hash).not.toContain(a.raw);
    expect(a.hash).toHaveLength(64);
    expect(a.prefix).toBe(a.raw.slice(0, 10));
  });
  it("confirmation ids are long and unguessable; order codes are short and readable", () => {
    const ids = new Set(Array.from({ length: 500 }, newConfirmationId));
    expect(ids.size).toBe(500);
    expect([...ids][0]).toMatch(/^cf_[A-Za-z0-9_-]{22}$/);
    expect(newOrderCode()).toMatch(/^TWG-[2-9A-HJKMNP-Z]{6}$/);
  });
});

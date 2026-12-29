import { describe, expect, it } from "vitest";
import { describeError, errorChain, isTransientDbError, withDbRetry } from "../src/db/retry.js";

/** Mimics what Drizzle throws: a generic wrapper whose `cause` is the driver error. */
const drizzleError = (cause: unknown) => Object.assign(new Error('Failed query: CREATE SCHEMA IF NOT EXISTS "drizzle"\nparams: '), { cause });
const driver = (message: string, code?: string) => Object.assign(new Error(message), code ? { code } : {});

describe("describeError", () => {
  it("shows the real reason hidden behind Drizzle's generic message", () => {
    const err = drizzleError(driver("connect ETIMEDOUT 3.64.1.2:5432", "ETIMEDOUT"));
    expect(describeError(err)).toBe('Failed query: CREATE SCHEMA IF NOT EXISTS "drizzle" | caused by: connect ETIMEDOUT 3.64.1.2:5432 (ETIMEDOUT)');
  });
  it("follows a chain of causes and survives odd values", () => {
    expect(errorChain(drizzleError(drizzleError(driver("inner", "X")))).map((c) => c.code)).toEqual([undefined, undefined, "X"]);
    expect(describeError("plain string")).toBe("plain string");
    expect(describeError(undefined)).toBe("unknown error");
  });
  it("never prints connection strings or passwords it was not given", () => {
    expect(describeError(drizzleError(driver("password authentication failed for user", "28P01")))).not.toMatch(/postgres(ql)?:\/\//);
  });
});

describe("isTransientDbError", () => {
  it.each([
    ["timeout while connecting", driver("timeout exceeded when trying to connect")],
    ["connection terminated", driver("Connection terminated unexpectedly")],
    ["compute waking", driver("the database system is starting up", "57P03")],
    ["network refused", driver("connect ECONNREFUSED", "ECONNREFUSED")],
    ["dns blip", driver("getaddrinfo EAI_AGAIN host", "EAI_AGAIN")],
    ["wrapped by drizzle", drizzleError(driver("read ECONNRESET", "ECONNRESET"))],
  ])("treats %s as retryable", (_name, err) => expect(isTransientDbError(err)).toBe(true));

  it.each([
    ["wrong password", drizzleError(driver("password authentication failed", "28P01"))],
    ["syntax error", driver("syntax error at or near", "42601")],
    ["unique violation", driver("duplicate key value", "23505")],
    ["plain bug", new TypeError("x is not a function")],
  ])("does not retry %s", (_name, err) => expect(isTransientDbError(err)).toBe(false));
});

describe("withDbRetry", () => {
  it("retries a transient failure, waiting longer each time, then succeeds", async () => {
    let calls = 0;
    const slept: number[] = [];
    const retried: number[] = [];
    const result = await withDbRetry(
      async () => {
        if (++calls < 3) throw drizzleError(driver("Connection terminated unexpectedly"));
        return "ok";
      },
      { sleep: async (ms) => void slept.push(ms), onRetry: (n) => retried.push(n) },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(slept).toEqual([3000, 6000]);
    expect(retried).toEqual([1, 2]);
  });
  it("gives up after the attempt limit and throws the last error", async () => {
    let calls = 0;
    await expect(withDbRetry(async () => { calls++; throw driver("connect ETIMEDOUT", "ETIMEDOUT"); }, { attempts: 3, sleep: async () => {} })).rejects.toThrow("ETIMEDOUT");
    expect(calls).toBe(3);
  });
  it("does not retry an error that retrying cannot fix", async () => {
    let calls = 0;
    await expect(withDbRetry(async () => { calls++; throw driver("password authentication failed", "28P01"); }, { sleep: async () => {} })).rejects.toThrow("password");
    expect(calls).toBe(1);
  });
});

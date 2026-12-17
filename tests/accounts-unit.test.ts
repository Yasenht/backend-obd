/**
 * AUTHENTICATION_AND_FLEET_MANAGEMENT §6.3–§6.5: credential rules, password
 * storage and the client address. No network, no database.
 */
import { expect } from "expect";
import { Env } from "@Core/common/mod.ts";
import {
  hashPassword,
  isReservedUsername,
  isValidEmail,
  isValidPhone,
  isValidUsername,
  isWeakPassword,
  maskEmail,
  needsRehash,
  verifyPassword,
} from "@Helpers/credentials.ts";
import { clientIp } from "@Helpers/rate-limits.ts";

Deno.test("accounts: username, email and phone formats", () => {
  for (const Good of ["ali", "driver.ali", "a1_b.c", "a".repeat(30)]) {
    expect(isValidUsername(Good)).toBe(true);
  }
  for (const Bad of ["al", "1ali", "Ali", "a b c", "علي", "a".repeat(31)]) {
    expect(isValidUsername(Bad)).toBe(false);
  }
  expect(isReservedUsername("admin")).toBe(true);
  expect(isReservedUsername("drive.scope")).toBe(true);
  expect(isReservedUsername("ali")).toBe(false);

  expect(isValidEmail("ali@example.com")).toBe(true);
  for (const Bad of ["ali", "ali@", "ali@example", "a b@c.com", "a@b..com"]) {
    expect(isValidEmail(Bad)).toBe(false);
  }

  expect(isValidPhone("+218910000000")).toBe(true);
  for (const Bad of ["0910000000", "+0910000000", "+21891", "+2189100x0000"]) {
    expect(isValidPhone(Bad)).toBe(false);
  }
  expect(maskEmail("driver@example.com")).toBe("d•••@example.com");
});

Deno.test("accounts: password policy matches the app (§6.4)", () => {
  const Weak: Array<[string, string | null]> = [
    ["short-1A", "ali"], // under 10 characters
    ["x".repeat(129), "ali"],
    ["aabbaabbaabb", "ali"], // fewer than 5 different characters
    ["my-Driver.Ali-pass", "driver.ali"], // contains the username
    ["password12", "ali"],
    ["Pass-word-99", "ali"], // symbols are ignored for common words
    ["1234567890", "ali"],
  ];
  for (const [Value, Username] of Weak) {
    expect(isWeakPassword(Value, Username)).toBe(true);
  }
  for (
    const Good of [
      "correct horse battery",
      "كلمة مرور طويلة",
      "password-of-my-long-choice", // far longer than the common word
      "abcdefghij", // no rule about symbols or capitals
    ]
  ) expect(isWeakPassword(Good, "ali")).toBe(false);
});

Deno.test("accounts: Argon2id with parameters, no 72-byte cut", async () => {
  const Long = "ك".repeat(60); // 120 bytes
  const Hash = await hashPassword(Long);
  expect(Hash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
  expect(needsRehash(Hash)).toBe(false);
  expect(needsRehash("$argon2id$v=19$m=4096,t=1,p=1$x$y")).toBe(true);
  expect(await verifyPassword(Long, Hash)).toBe(true);
  expect(await verifyPassword(`${"ك".repeat(59)}م`, Hash)).toBe(false);
  expect(await verifyPassword("anything", null)).toBe(false);
});

Deno.test("accounts: the client address is taken behind the proxy", () => {
  const ctx = (chain?: string) => ({
    request: {
      ip: "10.0.0.1",
      headers: new Headers(chain ? { "x-forwarded-for": chain } : {}),
    },
  });
  const Before = Env.configuration;
  try {
    Env.configuration = { ...Env.getAll(), TRUSTED_PROXY_HOPS: "1" };
    // The left entry is written by the client and must not be trusted.
    expect(clientIp(ctx("1.2.3.4, 203.0.113.9"))).toBe("203.0.113.9");
    expect(clientIp(ctx())).toBe("10.0.0.1");
    Env.configuration = { ...Env.getAll(), TRUSTED_PROXY_HOPS: "0" };
    expect(clientIp(ctx("1.2.3.4"))).toBe("10.0.0.1");
  } finally {
    Env.configuration = Before;
  }
});

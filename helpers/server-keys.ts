/**
 * Separate keys per purpose (AUTHENTICATION_AND_FLEET_MANAGEMENT §19.4).
 *
 * Each key can be configured on its own. When it is not, it is derived from
 * JWT_SECRET with a purpose label, so one purpose never reuses the bytes of
 * another and a deployment without the new settings still starts.
 */
import { Env } from "@Core/common/env.ts";

export type KeyPurpose = "access" | "otp" | "idempotency" | "lookup";

const Settings: Record<KeyPurpose, string | null> = {
  access: "ACCESS_TOKEN_KEY",
  otp: "OTP_HMAC_KEY",
  idempotency: "IDEMPOTENCY_HMAC_KEY",
  lookup: null,
};

const MinimumLength = 32;
const Encoder = new TextEncoder();
const Imported = new Map<string, Promise<CryptoKey>>();

const importHmac = (secret: Uint8Array) =>
  crypto.subtle.importKey(
    "raw",
    secret as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

const masterSecret = () => {
  const Secret = Env.getAll().JWT_SECRET;
  if (!Secret || Secret.length < MinimumLength) {
    throw new Error(
      "JWT_SECRET must be configured and at least 32 characters long.",
    );
  }
  return Secret;
};

const configured = (name: string) => {
  const Value = Env.getAll()[name];
  if (!Value) return null;
  if (Value.length < MinimumLength) {
    throw new Error(`${name} must be at least ${MinimumLength} characters.`);
  }
  return Value;
};

/** Called at start-up: a weak or missing key must stop the server. */
export const assertServerKeys = () => {
  masterSecret();
  for (const Name of Object.values(Settings)) if (Name) configured(Name);
  configured("ACCESS_TOKEN_KEY_PREVIOUS");
};

export const serverKey = (purpose: KeyPurpose): Promise<CryptoKey> => {
  const Name = Settings[purpose];
  const Own = Name ? configured(Name) : null;
  const CacheKey = `${purpose}:${Own ?? masterSecret()}:${!!Own}`;

  let Key = Imported.get(CacheKey);
  if (!Key) {
    Key = Own ? importHmac(Encoder.encode(Own)) : (async () => {
      const Master = await importHmac(Encoder.encode(masterSecret()));
      const Derived = await crypto.subtle.sign(
        "HMAC",
        Master,
        Encoder.encode(`drivescope:${purpose}:v1`),
      );
      return await importHmac(new Uint8Array(Derived));
    })();
    Imported.set(CacheKey, Key);
  }
  return Key;
};

/** The signing key being retired: still verifies, never signs (§19.4). */
export const previousAccessKey = (): Promise<CryptoKey> | null => {
  const Value = configured("ACCESS_TOKEN_KEY_PREVIOUS");
  return Value ? importHmac(Encoder.encode(Value)) : null;
};

const hex = (bytes: ArrayBuffer) =>
  Array.from(
    new Uint8Array(bytes),
    (byte) => byte.toString(16).padStart(2, "0"),
  )
    .join("");

export const hmacHex = async (purpose: KeyPurpose, text: string) =>
  hex(
    await crypto.subtle.sign(
      "HMAC",
      await serverKey(purpose),
      Encoder.encode(text),
    ),
  );

/** Constant-time comparison of two hex strings. */
export const sameText = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let Difference = 0;
  for (let index = 0; index < a.length; index++) {
    Difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return Difference === 0;
};

export const randomHex = (bytes: number) =>
  hex(crypto.getRandomValues(new Uint8Array(bytes)).buffer);

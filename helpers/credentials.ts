/**
 * Rules for usernames, emails, phones and passwords
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md §6.3–§6.5).
 * The app checks the same rules; the server must not rely on it.
 */
import { argon2id, argon2Verify } from "hash-wasm";
import { Problem, problem } from "@Helpers/envelope.ts";

const UsernamePattern = /^[a-z][a-z0-9._]{2,29}$/;
const EmailPattern = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const PhonePattern = /^\+[1-9][0-9]{7,14}$/;

const ReservedUsernames = new Set([
  "admin",
  "administrator",
  "root",
  "support",
  "system",
  "drivescope",
  "help",
  "security",
  "owner",
]);

export const normalizeUsername = (value: string) => value.trim().toLowerCase();
export const isValidUsername = (value: string) => UsernamePattern.test(value);
export const isReservedUsername = (value: string) =>
  ReservedUsernames.has(value.replace(/[._]/g, ""));

export const normalizeEmail = (value: string) => value.trim().toLowerCase();
export const isValidEmail = (value: string) =>
  value.length <= 254 && EmailPattern.test(value);

export const isValidPhone = (value: string) => PhonePattern.test(value);

const CommonWords = [
  "password",
  "qwerty",
  "qwertyuiop",
  "123456",
  "1234567890",
  "iloveyou",
  "admin",
  "welcome",
  "drivescope",
  "letmein",
];

/** §6.4. No rule about symbols or capitals: the app could not explain it. */
export const isWeakPassword = (password: string, username: string | null) => {
  const Length = [...password].length;
  if (Length < 10 || Length > 128) return true;
  if (new Set(password).size < 5) return true;

  const Lower = password.toLowerCase();
  if (username && username.length >= 3 && Lower.includes(username)) return true;

  const Plain = Lower.replace(/[^a-z0-9]/g, "");
  return CommonWords.some((word) =>
    Plain.includes(word) && Plain.length <= word.length + 4
  );
};

/** `d•••@example.com` (§7.2). */
export const maskEmail = (email: string) => {
  const At = email.lastIndexOf("@");
  return `${[...email][0] ?? ""}•••${email.slice(At)}`;
};

/* Password storage (§6.5) -------------------------------------------------- */

/** Argon2id at the OWASP minimum: 19 MiB, 2 passes, 1 lane. */
const Hashing = { memorySize: 19_456, iterations: 2, parallelism: 1 };

/** Hashes waiting or running; beyond this the server asks to retry. */
const MaxPendingHashes = 16;
let Pending = 0;
let Tail: Promise<unknown> = Promise.resolve();

/** One hash at a time: each needs 19 MiB, and small servers have little. */
const inTurn = async <T>(work: () => Promise<T>): Promise<T> => {
  if (Pending >= MaxPendingHashes) {
    throw problem(503, "SERVICE_UNAVAILABLE", { retryAfter: 2 });
  }
  Pending++;
  const Run = Tail.then(work);
  Tail = Run.catch(() => {});
  try {
    return await Run;
  } finally {
    Pending--;
  }
};

export const hashPassword = (password: string): Promise<string> =>
  inTurn(() =>
    argon2id({
      password: password.normalize("NFC"),
      salt: crypto.getRandomValues(new Uint8Array(16)),
      ...Hashing,
      hashLength: 32,
      outputType: "encoded",
    })
  );

let DummyHash: Promise<string> | null = null;

/**
 * Checks a password. Without a stored hash a dummy one is checked, so an
 * unknown user takes as long as a wrong password (§9.6).
 */
export const verifyPassword = async (
  password: string,
  hash: string | null | undefined,
): Promise<boolean> => {
  DummyHash ??= hashPassword(crypto.randomUUID());
  const Target = hash ?? await DummyHash;
  const Matches = await inTurn(() =>
    argon2Verify({ password: password.normalize("NFC"), hash: Target })
  ).catch((error: unknown) => {
    if (error instanceof Problem) throw error;
    return false;
  });
  return !!hash && Matches;
};

/** True when the hash was made with other parameters than today's. */
export const needsRehash = (hash: string) =>
  !hash.startsWith(
    `$argon2id$v=19$m=${Hashing.memorySize},t=${Hashing.iterations},p=${Hashing.parallelism}$`,
  );

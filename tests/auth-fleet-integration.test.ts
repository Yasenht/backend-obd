// deno-lint-ignore-file no-explicit-any
/**
 * AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md §25 against the
 * real HTTP server and a throwaway MongoDB replica set (transactions). Emails
 * go to an in-memory outbox; nothing is sent.
 */
import "../index.d.ts";
import { expect } from "expect";
import { Env, Loader } from "@Core/common/mod.ts";
import { Server as RouteServer } from "@Core/common/mod.ts";
import { APIController } from "@Core/controller.ts";
import { createAppServer } from "@Core/server.ts";
import { findUnguardedRoutes } from "@Helpers/access-guard.ts";
import { RouteRules } from "@Helpers/route-rules.ts";
import { releaseQuarantine } from "@Helpers/vehicle-claims.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { DiagnosticScanModel } from "@Models/health.ts";
import { hasMongod, startMongo } from "./fixtures/mongo.ts";
import { emailsSettled, sendEmail, setEmailTransport } from "@Helpers/email.ts";
import {
  AccountModel,
  ChallengeModel,
  RateCounterModel,
  SecurityEventModel,
  SessionModel,
} from "@Models/account.ts";

/** Messages the server tried to send, newest last. */
const Outbox: Array<{ to: string; subject: string; text: string }> = [];

const codeFor = async (email: string) => {
  await emailsSettled();
  const Message = Outbox.findLast((item) => item.to === email);
  return /^([0-9]{6})$/m.exec(Message?.text ?? "")?.[1] ?? "";
};

const wrongCode = (code: string) => code === "111111" ? "222222" : "111111";

/** Forgets every counter, so one step cannot limit the next. */
const resetLimits = () => RateCounterModel.collection.deleteMany({});

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const Password = "Correct-Horse-9!";
const Consent = {
  termsVersion: "2026-12-17",
  privacyVersion: "2026-12-17",
  acceptedAt: "2026-12-17T10:15:00.000Z",
};

const registration = (
  username: string,
  extra: Record<string, unknown> = {},
) => ({
  username,
  email: `${username}@example.test`,
  phone: "+218910000000",
  password: Password,
  consent: Consent,
  ...extra,
});

/** Every route of the API, as the router knows it. */
const allRoutes = async () => {
  const Found: Array<{ name: string; method: string; path: string }> = [];
  await new RouteServer(APIController).prepare((routes: any[]) => {
    for (const Route of routes) {
      Found.push({
        name: `${Route.scope}.${Route.options.name}`,
        method: Route.options.method.toUpperCase(),
        path: Route.endpoint.replace(/^\/api/, ""),
      });
    }
  });
  return Found;
};

/** Registers, confirms and signs in. */
const signUp = async (username: string) => {
  await resetLimits();
  const Registered = await call(
    "POST",
    "/auth/register",
    registration(username),
  );
  expect(Registered.status).toBe(201);
  const Verified = await call("POST", "/auth/email/verify", {
    challengeId: Registered.data.challengeId,
    code: await codeFor(`${username}@example.test`),
  });
  expect(Verified.status).toBe(200);
  return await signIn(username);
};

const signIn = async (username: string, password = Password) => {
  const Login = await call("POST", "/auth/login", {
    username,
    password,
    remember: true,
    deviceName: "Test phone",
  });
  expect(Login.status).toBe(200);
  return Login.data as {
    accessToken: string;
    refreshToken: string;
    account: any;
  };
};

let Host = "";

const call = async (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => {
  const Answer = await fetch(`${Host}/api${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const Text = await Answer.text();
  let Json: any = null;
  try {
    Json = Text ? JSON.parse(Text) : null;
  } catch {
    Json = null;
  }
  return {
    status: Answer.status,
    body: Json,
    data: Json?.data,
    code: Json?.messages?.[0]?.code,
    headers: Answer.headers,
  };
};

Deno.test({
  name: "accounts, ownership and fleets against MongoDB",
  ignore: !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo(undefined, "auth_fleet", {
      replicaSet: true,
    });

    Env.configuration = {
      ...Env.getAll(),
      DATABASE_CONNECTION_STRING: Mongo.url,
      JWT_SECRET: "auth-fleet-integration-secret-0123456789abcdef",
      GEMINI_API_KEY: "",
      RATE_LIMITER_ENABLED: "0",
    };

    setEmailTransport((email) => {
      Outbox.push(email);
      return Promise.resolve();
    });

    await Loader.load({ excludeTypes: ["templates", "models"] });
    const Server = createAppServer();
    const { port } = await Server.start();
    Host = `http://localhost:${port}`;

    try {
      await t.step("phase 0: nobody can list vehicles or records", async () => {
        const Created = await call("POST", "/vehicles/", {
          vin: "1HGCM82633A004352",
          vehicle_name: "Leaky car",
        });
        expect(Created.status).toBe(201);

        for (
          const Query of ["search=Leaky", "vehicle_name=Leaky", "q=1HGCM"]
        ) {
          const List = await call("GET", `/vehicles/search/?${Query}`);
          expect(List.status).toBe(200);
          expect(List.data.results).toEqual([]);
        }
        expect((await call("GET", "/vehicles/?search=Leaky")).data.results)
          .toEqual([]);

        // A complete VIN still finds an ownerless vehicle.
        const ByVin = await call(
          "GET",
          "/vehicles/search/?vin=1HGCM82633A004352",
        );
        expect(ByVin.data.results.length).toBe(1);

        expect((await call("GET", "/health/vehicles/profiles")).status)
          .toBe(401);
        expect((await call("GET", "/health/sync")).status).toBe(401);
      });
      /* ---- §25.1 accounts and sessions ------------------------------- */

      await t.step("registration: fields, consent and envelope", async () => {
        const Bad = await call("POST", "/auth/register", {
          username: "1x",
          email: "nope",
          phone: "0910000000",
          password: "short",
          consent: Consent,
        });
        expect(Bad.status).toBe(422);
        expect(Bad.body.messages.map((item: any) => [item.field, item.code]))
          .toEqual([
            ["username", "INVALID_USERNAME"],
            ["email", "INVALID_EMAIL"],
            ["phone", "INVALID_PHONE"],
            ["password", "WEAK_PASSWORD"],
          ]);
        expect(Bad.body.status).toBe(false);
        expect(typeof Bad.body.requestId).toBe("string");
        expect(Bad.headers.get("cache-control")).toBe("no-store");

        // Type confusion is a 400, never a database query (§19.2).
        const Injected = await call("POST", "/auth/login", {
          username: { $ne: null },
          password: { $ne: null },
        });
        expect(Injected.status).toBe(400);
        expect(Injected.code).toBe("INVALID_REQUEST");

        const NoConsent = await call(
          "POST",
          "/auth/register",
          registration("no.consent", {
            consent: { ...Consent, termsVersion: "1999-01-01" },
          }),
        );
        expect([NoConsent.status, NoConsent.code]).toEqual([
          422,
          "CONSENT_REQUIRED",
        ]);
        expect(NoConsent.body.messages[0].field).toBeUndefined();

        // Pre-existing scaffolding answered 200 {} here (§9.8).
        expect((await call("GET", "/auth/me")).code).toBe("UNAUTHENTICATED");
      });

      await t.step(
        "email code: attempts, parallel guesses, resend",
        async () => {
          await resetLimits();
          const Registered = await call(
            "POST",
            "/auth/register",
            registration("ali.k"),
          );
          expect(Registered.status).toBe(201);
          expect(Registered.data.maskedEmail).toBe("a•••@example.test");
          expect(Registered.data.expiresIn).toBe(300);
          const Code = await codeFor("ali.k@example.test");
          expect(Code).toMatch(/^[0-9]{6}$/);

          // Pending accounts never get tokens, and learn it only with the
          // right password.
          const Pending = await call("POST", "/auth/login", {
            username: "ali.k",
            password: Password,
          });
          expect([Pending.status, Pending.code]).toEqual([
            403,
            "EMAIL_NOT_VERIFIED",
          ]);
          expect(Pending.data.challengeId).toBe(Registered.data.challengeId);
          expect(Pending.data.accessToken).toBeUndefined();
          expect(
            (await call("POST", "/auth/login", {
              username: "ali.k",
              password: "Wrong-Password-1",
            })).code,
          ).toBe("INVALID_CREDENTIALS");

          // 20 guesses in parallel: at most 5 are compared, then even the
          // right code fails.
          const Guesses = await Promise.all(
            Array.from(
              { length: 20 },
              () =>
                call("POST", "/auth/email/verify", {
                  challengeId: Registered.data.challengeId,
                  code: wrongCode(Code),
                }),
            ),
          );
          const Codes = Guesses.map((item) => item.code);
          expect(Codes.filter((code) => code === "OTP_INVALID").length).toBe(5);
          expect(Codes.filter((code) => code === "OTP_LOCKED").length).toBe(15);
          const Late = await call("POST", "/auth/email/verify", {
            challengeId: Registered.data.challengeId,
            code: Code,
          });
          expect([Late.status, Late.code]).toEqual([422, "OTP_LOCKED"]);

          await resetLimits();
          const Soon = await call("POST", "/auth/otp/resend", {
            challengeId: Registered.data.challengeId,
          });
          expect([Soon.status, Soon.code]).toEqual([429, "OTP_COOLDOWN"]);
          expect(Number(Soon.headers.get("retry-after"))).toBeGreaterThan(0);

          await ChallengeModel.collection.updateMany({}, {
            $set: { sentAt: new Date(Date.now() - 61_000) },
          });
          const Again = await call("POST", "/auth/otp/resend", {
            challengeId: Registered.data.challengeId,
          });
          expect(Again.status).toBe(200);

          // A new code makes the previous one useless.
          expect(
            (await call("POST", "/auth/email/verify", {
              challengeId: Registered.data.challengeId,
              code: Code,
            })).code,
          ).toBe("CHALLENGE_NOT_FOUND");

          const Body = {
            challengeId: Again.data.challengeId,
            code: await codeFor("ali.k@example.test"),
          };
          const Verified = await call("POST", "/auth/email/verify", Body);
          expect(Verified.status).toBe(200);
          expect(Verified.body).toEqual({ status: true, data: null });
          // The first answer may have been lost: the same code again is fine.
          expect((await call("POST", "/auth/email/verify", Body)).status)
            .toBe(200);
        },
      );

      await t.step("usernames and confirmed emails are unique", async () => {
        await resetLimits();
        const Taken = await call(
          "POST",
          "/auth/register",
          registration("ali.k"),
        );
        expect(Taken.status).toBe(409);
        expect(Taken.body.messages.map((item: any) => item.code)).toEqual([
          "USERNAME_TAKEN",
          "EMAIL_TAKEN",
        ]);

        const available = async (name: string) =>
          (await call("GET", `/auth/username-availability?username=${name}`))
            .data.available;
        expect(await available("ali.k")).toBe(false);
        expect(await available("support")).toBe(false);
        expect(await available("free.name")).toBe(true);

        // Two pending accounts may hold one address; the first to confirm
        // wins (§6.3).
        await resetLimits();
        const First = await call(
          "POST",
          "/auth/register",
          registration("first", { email: "shared@example.test" }),
        );
        const FirstCode = await codeFor("shared@example.test");
        await resetLimits();
        const Second = await call(
          "POST",
          "/auth/register",
          registration("second", { email: "shared@example.test" }),
        );
        const SecondCode = await codeFor("shared@example.test");
        expect([First.status, Second.status]).toEqual([201, 201]);
        expect(
          (await call("POST", "/auth/email/verify", {
            challengeId: Second.data.challengeId,
            code: SecondCode,
          })).status,
        ).toBe(200);
        const Lost = await call("POST", "/auth/email/verify", {
          challengeId: First.data.challengeId,
          code: FirstCode,
        });
        expect([Lost.status, Lost.code]).toEqual([409, "EMAIL_TAKEN"]);
      });

      await t.step("login: one answer for unknown and wrong", async () => {
        await resetLimits();
        const login = (username: string, password: string) =>
          call("POST", "/auth/login", { username, password });
        const Unknown = await login("nobody.here", Password);
        const Wrong = await login("ali.k", "Wrong-Password-1");
        expect(Unknown.status).toBe(401);
        expect({ ...Unknown.body, requestId: 0 }).toEqual({
          ...Wrong.body,
          requestId: 0,
        });

        // The 6th failure in 15 minutes is limited, even when correct.
        for (let index = 0; index < 4; index++) {
          await login("ali.k", "Wrong-Password-1");
        }
        const Limited = await login("ali.k", Password);
        expect([Limited.status, Limited.code]).toEqual([429, "RATE_LIMITED"]);
        expect(Number(Limited.headers.get("retry-after"))).toBeGreaterThan(0);
        await resetLimits();
      });

      await t.step("refresh: rotation, lost answers and reuse", async () => {
        const refresh = (refreshToken: string) =>
          call("POST", "/auth/refresh", { refreshToken });
        const me = (token: string) =>
          call("GET", "/auth/me", undefined, bearer(token));

        const Login = await signIn("ali.k");
        const Other = await signIn("ali.k");
        expect((await me(Login.accessToken)).data.username).toBe("ali.k");

        // The answer of the first refresh is lost; 2 hours later the phone
        // sends the same token again and stays signed in.
        const Lost = await refresh(Login.refreshToken);
        expect(Lost.status).toBe(200);
        await SessionModel.collection.updateMany({}, {
          $set: { rotatedAt: new Date(Date.now() - 2 * 3600_000) },
        });
        const Repeated = await refresh(Login.refreshToken);
        expect(Repeated.status).toBe(200);
        expect(Repeated.data.account.username).toBe("ali.k");
        // The pair it replaces no longer works.
        expect((await me(Lost.data.accessToken)).code).toBe("UNAUTHENTICATED");
        expect((await me(Repeated.data.accessToken)).status).toBe(200);

        // Now the newer pair was used: the retired token is a theft signal.
        const Reused = await refresh(Login.refreshToken);
        expect([Reused.status, Reused.code]).toEqual([401, "TOKEN_REUSED"]);
        expect((await refresh(Repeated.data.refreshToken)).code)
          .toBe("SESSION_REVOKED");
        expect((await me(Repeated.data.accessToken)).code)
          .toBe("SESSION_REVOKED");
        // Other sessions of the account stay valid.
        expect((await me(Other.accessToken)).status).toBe(200);

        // Two refreshes at once never create two working pairs.
        const Pair = await Promise.all([
          refresh(Other.refreshToken),
          refresh(Other.refreshToken),
        ]);
        const Working = [];
        for (const Item of Pair) {
          if (
            Item.status === 200 &&
            (await me(Item.data.accessToken)).status === 200
          ) Working.push(Item);
        }
        expect(Working.length).toBe(1);
        expect(Pair.every((item) => [200, 503].includes(item.status)))
          .toBe(true);

        expect((await refresh("x".repeat(43))).code).toBe("REFRESH_INVALID");
        expect((await me("a.b.c")).code).toBe("UNAUTHENTICATED");
      });

      await t.step("sessions: list, end one, logout, logout all", async () => {
        const One = await signIn("ali.k");
        const Two = await signIn("ali.k");
        const List = await call(
          "GET",
          "/auth/sessions",
          undefined,
          bearer(One.accessToken),
        );
        expect(List.data.totalCount).toBe(List.data.results.length);
        expect(List.data.results.filter((item: any) => item.current).length)
          .toBe(1);
        expect(Object.keys(List.data.results[0]).sort()).toEqual([
          "createdAt",
          "current",
          "deviceName",
          "id",
          "lastActiveAt",
        ]);

        const Mine = await call(
          "GET",
          "/auth/sessions",
          undefined,
          bearer(Two.accessToken),
        );
        const TwoId = Mine.data.results.find((item: any) => item.current).id;
        const end = () =>
          call(
            "DELETE",
            `/auth/sessions/${TwoId}`,
            undefined,
            bearer(One.accessToken),
          );
        expect((await end()).status).toBe(200);
        expect((await end()).status).toBe(200);
        expect(
          (await call("GET", "/auth/me", undefined, bearer(Two.accessToken)))
            .code,
        ).toBe("SESSION_REVOKED");

        const Stranger = await signUp("stranger");
        const Foreign = await call(
          "DELETE",
          `/auth/sessions/${TwoId}`,
          undefined,
          bearer(Stranger.accessToken),
        );
        expect([Foreign.status, Foreign.code]).toEqual([
          404,
          "SESSION_NOT_FOUND",
        ]);

        // Unknown tokens get the same answer as real ones.
        const Out = await call("POST", "/auth/logout", {
          refreshToken: "y".repeat(43),
        });
        expect(Out.body).toEqual({ status: true, data: null });

        // No body and no content type (§3.3).
        expect(
          (await call(
            "POST",
            "/auth/logout-all",
            undefined,
            bearer(One.accessToken),
          )).status,
        ).toBe(200);
        expect(
          (await call("GET", "/auth/me", undefined, bearer(One.accessToken)))
            .status,
        ).toBe(401);
      });

      await t.step(
        "recovery reveals nothing and resets everything",
        async () => {
          await resetLimits();
          const forgot = (identifier: string) =>
            call("POST", "/auth/password/forgot", { identifier });
          const Session = await signIn("ali.k");

          const StartReal = performance.now();
          const Real = await forgot("ali.k@example.test");
          const RealMs = performance.now() - StartReal;
          const StartDecoy = performance.now();
          const Decoy = await forgot("nobody@example.test");
          const DecoyMs = performance.now() - StartDecoy;

          expect([Real.status, Decoy.status]).toEqual([200, 200]);
          expect(Object.keys(Real.data)).toEqual(Object.keys(Decoy.data));
          expect([Real.data.maskedEmail, Decoy.data.maskedEmail])
            .toEqual([null, null]);
          expect(Math.abs(RealMs - DecoyMs)).toBeLessThan(150);
          // Asked again within a minute: the same challenge.
          expect((await forgot("nobody@example.test")).data.challengeId)
            .toBe(Decoy.data.challengeId);
          await emailsSettled();
          expect(Outbox.some((item) => item.to === "nobody@example.test"))
            .toBe(false);

          // A decoy counts down and locks like a real one.
          const Code = await codeFor("ali.k@example.test");
          for (const Id of [Decoy.data.challengeId]) {
            const Left = [];
            for (let index = 0; index < 5; index++) {
              const Guess = await call("POST", "/auth/password/verify", {
                challengeId: Id,
                code: "123456",
              });
              Left.push(Guess.data.attemptsLeft);
            }
            expect(Left).toEqual([4, 3, 2, 1, 0]);
            expect(
              (await call("POST", "/auth/password/verify", {
                challengeId: Id,
                code: "123456",
              })).code,
            ).toBe("OTP_LOCKED");
          }

          // A recovery challenge does not work on the email route.
          expect(
            (await call("POST", "/auth/email/verify", {
              challengeId: Real.data.challengeId,
              code: Code,
            })).code,
          ).toBe("CHALLENGE_NOT_FOUND");

          const Verified = await call("POST", "/auth/password/verify", {
            challengeId: Real.data.challengeId,
            code: Code,
          });
          expect(Verified.status).toBe(200);
          const reset = (newPassword: string) =>
            call("POST", "/auth/password/reset", {
              resetToken: Verified.data.resetToken,
              newPassword,
            });
          // Rejected passwords do not use up the token.
          const Weak = await reset("ali.k-ali.k");
          expect([Weak.status, Weak.code, Weak.body.messages[0].field])
            .toEqual([422, "WEAK_PASSWORD", "newPassword"]);
          const Same = await reset(Password);
          expect([Same.code, Same.body.messages[0].field])
            .toEqual(["PASSWORD_REUSED", undefined]);
          expect((await reset("Another-Horse-7!")).status).toBe(200);
          expect((await reset("Third-Horse-77!")).code)
            .toBe("RESET_TOKEN_INVALID");

          expect(
            (await call(
              "GET",
              "/auth/me",
              undefined,
              bearer(Session.accessToken),
            )).code,
          ).toBe("SESSION_REVOKED");
          await emailsSettled();
          expect(Outbox.at(-1)!.subject).toContain("تم تغيير كلمة المرور");
        },
      );

      await t.step("change password and restricted sessions", async () => {
        await resetLimits();
        const Session = await signIn("ali.k", "Another-Horse-7!");
        const Elsewhere = await signIn("ali.k", "Another-Horse-7!");
        const change = (currentPassword: string, newPassword: string) =>
          call(
            "POST",
            "/auth/password/change",
            { currentPassword, newPassword },
            bearer(Session.accessToken),
          );

        const Wrong = await change("Not-It-At-All-1", Password);
        expect([Wrong.status, Wrong.code]).toEqual([422, "WRONG_PASSWORD"]);
        expect(Wrong.body.messages[0].field).toBeUndefined();

        // A temporary password opens only the routes of §5.5.
        await AccountModel.collection.updateOne({ username: "ali.k" }, {
          $set: { mustChangePassword: true },
        });
        const auth = bearer(Session.accessToken);
        expect((await call("GET", "/auth/sessions", undefined, auth)).code)
          .toBe("PASSWORD_CHANGE_REQUIRED");
        expect(
          (await call("GET", "/auth/me", undefined, auth)).data
            .mustChangePassword,
        ).toBe(true);
        const Refreshed = await call("POST", "/auth/refresh", {
          refreshToken: Elsewhere.refreshToken,
        });
        expect([Refreshed.status, Refreshed.data.account.mustChangePassword])
          .toEqual([200, true]);

        const Changed = await change("Another-Horse-7!", Password);
        expect(Changed.status).toBe(200);
        expect(Changed.data.account.mustChangePassword).toBe(false);
        expect(
          (await call(
            "GET",
            "/auth/me",
            undefined,
            bearer(Changed.data.accessToken),
          )).status,
        ).toBe(200);
        expect(
          (await call(
            "GET",
            "/auth/me",
            undefined,
            bearer(Refreshed.data.accessToken),
          )).code,
        ).toBe("SESSION_REVOKED");
      });

      await t.step("suspension works on the next request", async () => {
        await resetLimits();
        const Session = await signIn("ali.k");
        await AccountModel.collection.updateOne({ username: "ali.k" }, {
          $set: { status: "suspended" },
        });
        const Me = await call(
          "GET",
          "/auth/me",
          undefined,
          bearer(Session.accessToken),
        );
        expect([Me.status, Me.code]).toEqual([403, "ACCOUNT_SUSPENDED"]);
        expect(
          (await call("POST", "/auth/login", {
            username: "ali.k",
            password: "Wrong-Password-1",
          })).code,
        ).toBe("INVALID_CREDENTIALS");
        expect(
          (await call("POST", "/auth/login", {
            username: "ali.k",
            password: Password,
          })).code,
        ).toBe("ACCOUNT_SUSPENDED");
        await AccountModel.collection.updateOne({ username: "ali.k" }, {
          $set: { status: "active" },
        });
      });

      await t.step("profile changes only name and phone", async () => {
        const Session = await signIn("ali.k");
        const auth = bearer(Session.accessToken);
        const Updated = await call("PATCH", "/auth/me", {
          displayName: "  Ali K.  ",
          phone: "+218930000001",
          status: "disabled",
          username: "root",
          canCreateFleet: true,
        }, auth);
        expect(Updated.data).toMatchObject({
          displayName: "Ali K.",
          phone: "+218930000001",
          username: "ali.k",
          status: "active",
        });
        const Bad = await call("PATCH", "/auth/me", {
          displayName: "Ali",
          phone: "123",
        }, auth);
        expect([Bad.code, Bad.body.messages[0].field])
          .toEqual(["INVALID_PHONE", "phone"]);
      });

      await t.step("stored data holds no password, code or token", async () => {
        const Events = await SecurityEventModel.collection.find({}).toArray();
        const Actions = new Set(Events.map((item: any) => item.action));
        for (
          const Action of [
            "auth.register",
            "auth.email_verified",
            "auth.login",
            "auth.login_failed",
            "auth.token_reused",
            "auth.password_reset",
            "auth.otp_locked",
            "auth.rate_limited",
          ]
        ) expect(Actions.has(Action)).toBe(true);

        const Stored = JSON.stringify([
          Events,
          await ChallengeModel.collection.find({}).toArray(),
          await AccountModel.collection.find({}).toArray(),
          await SessionModel.collection.find({}).toArray(),
          await RateCounterModel.collection.find({}).toArray(),
        ]);
        expect(Stored).not.toContain(Password);
        for (const Message of Outbox) {
          const Code = /^([0-9]{6})$/m.exec(Message.text)?.[1];
          if (Code) expect(Stored).not.toContain(`"${Code}"`);
        }
      });

      /* ---- §24 phase 2: ownership ------------------------------------ */

      await t.step("every route has a rule and a guard", async () => {
        expect(await findUnguardedRoutes()).toEqual([]);
      });

      let CarA: any;
      const Tokens: Record<string, Record<string, string>> = {};

      await t.step("registering a car sets its owner", async () => {
        await resetLimits();
        Tokens.a = bearer((await signUp("owner.a")).accessToken);
        Tokens.b = bearer((await signUp("owner.b")).accessToken);

        const body = { vin: "2HGCM82633A004353", vehicle_name: "Car A" };
        const Created = await call("POST", "/vehicles/", body, Tokens.a);
        expect(Created.status).toBe(201);
        CarA = Created.data;

        // The same car again is the same car; another account gets its own.
        const Again = await call("POST", "/vehicles/", body, Tokens.a);
        expect([Again.status, Again.data._id]).toEqual([200, CarA._id]);
        const Other = await call("POST", "/vehicles/", body, Tokens.b);
        expect(Other.status).toBe(201);
        expect(Other.data._id).not.toBe(CarA._id);
        expect(JSON.stringify(Other.body)).not.toContain(CarA._id);

        const search = async (headers?: Record<string, string>) =>
          (await call(
            "GET",
            "/vehicles/search/?search=Car",
            undefined,
            headers,
          )).data.results.map((item: any) => item._id);
        expect(await search(Tokens.a)).toEqual([CarA._id]);
        expect(await search(Tokens.b)).toEqual([Other.data._id]);
        expect(await search()).toEqual([]);
        expect(
          (await call("GET", "/vehicles/search/?vin=2HGCM82633A004353")).data
            .results,
        ).toEqual([]);
      });

      await t.step("no route opens another account's car", async () => {
        const Routes = (await allRoutes()).filter((route) =>
          RouteRules[route.name]?.kind === "vehicle"
        );
        expect(Routes.length).toBeGreaterThan(70);

        for (const Route of Routes) {
          const Rule = RouteRules[Route.name] as any;
          for (const Id of [CarA._id, CarA.id]) {
            const Raw = Rule.param === "id"
              ? Id
              : encodeURIComponent(`vehicle:${Id}`);
            const Path = Route.path
              .replace(`:${Rule.param}`, Raw)
              .replace(/:[a-zA-Z]+\??/g, "x1");

            for (const Who of ["b", "nobody"]) {
              const Body = ["GET", "DELETE"].includes(Route.method)
                ? undefined
                : { fromVehicleId: "vehicle:x", vehicleId: `vehicle:${Id}` };
              const Answer = await call(Route.method, Path, Body, Tokens[Who]);
              const Expected = Who === "nobody" && Rule.signedIn
                ? [401, "UNAUTHENTICATED"]
                : [404, "VEHICLE_NOT_FOUND"];
              if (
                Answer.status !== Expected[0] || Answer.code !== Expected[1]
              ) {
                throw new Error(
                  `${Route.method} ${Path} as ${Who}: ${Answer.status} ${Answer.code}`,
                );
              }
            }
          }
        }

        // Unknown and foreign vehicles are indistinguishable.
        const read = (id: string) =>
          call("GET", `/vehicles/${id}/`, undefined, Tokens.b);
        const strip = (item: any) => ({ ...item.body, requestId: 0 });
        expect(strip(await read(CarA._id)))
          .toEqual(strip(await read("000000000000000000000001")));
      });

      await t.step("vehicle ids in bodies are checked too", async () => {
        const Mine = (await call("POST", "/vehicles/", {
          vin: "3HGCM82633A004354",
          vehicle_name: "Car B2",
        }, Tokens.b)).data;
        const Steal = await call(
          "POST",
          `/health/vehicles/vehicle%3A${Mine._id}/migrate`,
          { fromVehicleId: `vehicle:${CarA._id}` },
          Tokens.b,
        );
        expect([Steal.status, Steal.code]).toEqual([404, "VEHICLE_NOT_FOUND"]);

        for (const Who of ["b", "nobody"]) {
          const Analyse = await call("POST", "/analyze/dtc", {
            codes: ["P0171"],
            vehicleId: `vehicle:${CarA.id}`,
          }, Tokens[Who]);
          expect([Analyse.status, Analyse.code])
            .toEqual([404, "VEHICLE_NOT_FOUND"]);
        }
      });

      const PathA = () => `/health/vehicles/vehicle%3A${CarA._id}`;

      await t.step("the owner works with the car as before", async () => {
        const Odometer = await call("POST", `${PathA()}/odometer`, {
          km: 129204,
          source: "manual",
          recordedAt: "2026-12-10T08:00:00.000Z",
        }, { ...Tokens.a, "Idempotency-Key": "odo-a1" });
        expect(Odometer.status).toBe(201);
        expect(
          (await call("GET", `${PathA()}/odometer`, undefined, Tokens.a)).data
            .km,
        ).toBe(129204);
        expect(
          (await call("GET", "/health/vehicles/profiles", undefined, Tokens.a))
            .data.results.length,
        ).toBeGreaterThan(0);

        // Trip routes refused every real car before: now the owner can.
        const Part = await call("PUT", `${PathA()}/trips/trip-1/route/0`, {
          source: "phone_gps",
          points: [[1765440000000, 24.7, 46.6]],
        }, Tokens.a);
        expect(Part.code ?? Part.status).toBe("ROUTES_UNAVAILABLE");
      });

      await t.step("claiming a car hides its older records", async () => {
        const Vin = "4HGCM82633A004355";
        const Old = (await call("POST", "/vehicles/", {
          vin: Vin,
          vehicle_name: "Before accounts",
        })).data;
        const Path = `/health/vehicles/vehicle%3A${Old._id}`;
        const reading = (km: number, key: string, headers = {}) =>
          call("POST", `${Path}/odometer`, {
            km,
            source: "manual",
            recordedAt: "2026-12-01T08:00:00.000Z",
          }, { "Idempotency-Key": key, ...headers });
        expect((await reading(50_000, "old-1")).status).toBe(201);

        // Invisible to a signed-in account until it registers the car.
        expect(
          (await call("GET", Path + "/odometer", undefined, Tokens.a))
            .status,
        ).toBe(404);

        const Claims = await Promise.all(
          ["a", "b"].map((who) =>
            call("POST", "/vehicles/", {
              vin: Vin,
              vehicle_name: `Claimed by ${who}`,
            }, Tokens[who])
          ),
        );
        const Winners = Claims.filter((item) => item.data._id === Old._id);
        expect(Winners.length).toBe(1);
        const Winner = Claims.indexOf(Winners[0]) === 0 ? "a" : "b";
        const Loser = Winner === "a" ? "b" : "a";

        const read = (who: string | null) =>
          call(
            "GET",
            `${Path}/odometer/history`,
            undefined,
            who ? Tokens[who] : {},
          );
        const Hidden = await read(Winner);
        expect([Hidden.status, Hidden.data.totalCount]).toEqual([200, 0]);
        expect((await read(Loser)).status).toBe(404);
        expect((await read(null)).status).toBe(404);

        expect((await reading(51_000, "new-1", Tokens[Winner])).status)
          .toBe(201);
        // Nothing was lost: the operator can give the records back.
        const Vehicle = await VehicleModel.findOne({ id: Old.id });
        expect((await releaseQuarantine(Vehicle)).released)
          .toBeGreaterThan(0);
        expect((await read(Winner)).data.totalCount).toBe(2);
        expect(await DiagnosticScanModel.countDocuments({})).toBe(0);
      });

      await t.step(
        "ENFORCE_AUTH refuses requests without a token",
        async () => {
          const Ownerless = (await call("POST", "/vehicles/", {
            vin: "5HGCM82633A004356",
            vehicle_name: "Nobody's",
          })).data;
          const path = `/vehicles/${Ownerless._id}/`;
          expect((await call("GET", path)).status).toBe(200);

          const Before = Env.configuration;
          Env.configuration = { ...Env.getAll(), ENFORCE_AUTH: "1" };
          try {
            const Refused = await call("GET", path);
            expect([Refused.status, Refused.code])
              .toEqual([401, "UNAUTHENTICATED"]);
            expect((await call("GET", "/health/healthz")).status).toBe(200);
            expect(
              (await call("GET", `/vehicles/${CarA._id}/`, undefined, Tokens.a))
                .status,
            ).toBe(200);
          } finally {
            Env.configuration = Before;
          }
        },
      );

      await t.step("email: Brevo first, Resend when it fails", async () => {
        await resetLimits();
        const Before = Env.configuration;
        const RealFetch = globalThis.fetch;
        const Requests: Array<{ url: string; headers: Headers; body: any }> =
          [];
        let BrevoStatus = 201;

        setEmailTransport(null);
        Env.configuration = {
          ...Env.getAll(),
          EMAIL_PROVIDER: "brevo",
          EMAIL_API_KEY: "brevo-test-key",
          EMAIL_FALLBACK_API_KEY: "resend-test-key",
          EMAIL_FROM: "no-reply@mail.example.test",
        };
        globalThis.fetch = ((url: string, init: any) => {
          if (!String(url).startsWith("https://api.")) {
            return RealFetch(url, init);
          }
          Requests.push({
            url: String(url),
            headers: new Headers(init.headers),
            body: JSON.parse(init.body),
          });
          return Promise.resolve(
            new Response("{}", {
              status: String(url).includes("brevo") ? BrevoStatus : 200,
            }),
          );
        }) as typeof fetch;

        try {
          const code = { type: "verification_code", code: "012345" } as const;
          sendEmail("a@example.test", code);
          await emailsSettled();
          expect(Requests.length).toBe(1);
          expect(Requests[0].url).toBe("https://api.brevo.com/v3/smtp/email");
          expect(Requests[0].headers.get("api-key")).toBe("brevo-test-key");
          expect(Requests[0].body).toMatchObject({
            sender: { email: "no-reply@mail.example.test", name: "DriveScope" },
            to: [{ email: "a@example.test" }],
          });
          expect(Requests[0].body.textContent).toContain("012345");
          // §7.6: no link, and no code in the subject.
          expect(Requests[0].body.htmlContent).not.toContain("http");
          expect(Requests[0].body.subject).not.toContain("012345");

          BrevoStatus = 500;
          sendEmail("b@example.test", code);
          await emailsSettled();
          expect(Requests.at(-1)!.url).toBe("https://api.resend.com/emails");
          expect(Requests.at(-1)!.headers.get("authorization"))
            .toBe("Bearer resend-test-key");
          expect(Requests.at(-1)!.body.to).toEqual(["b@example.test"]);

          // The server-wide ceiling (§7.3) stops sending.
          Env.configuration = { ...Env.getAll(), EMAIL_DAILY_LIMIT: "1" };
          const Sent = Requests.length;
          sendEmail("c@example.test", code);
          await emailsSettled();
          expect(Requests.length).toBe(Sent);
        } finally {
          globalThis.fetch = RealFetch;
          Env.configuration = Before;
        }
      });
    } finally {
      setEmailTransport(null);
      await Server.end();
      await Mongo.stop();
    }
  },
});

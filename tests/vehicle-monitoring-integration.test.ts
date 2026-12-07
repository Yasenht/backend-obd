// deno-lint-ignore-file no-explicit-any
/**
 * Integration tests for VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md (VM1–VM12)
 * and LIVE_DATA_MONITORING_BACKEND_REQUIREMENTS.md (LM1–LM3) against the real
 * HTTP server and a real MongoDB. The LM3 model is a scripted provider —
 * no network call to Gemini is made.
 *
 * Database: `MONITORING_TEST_DATABASE_URL` if set; otherwise a throwaway
 * `mongod` is started on a random port in a temporary directory. The test is
 * skipped when neither is available.
 */
import "../index.d.ts";
import { expect } from "expect";
import { ObjectId } from "mongo";
import { Env, Loader } from "@Core/common/mod.ts";
import { createAppServer } from "@Core/server.ts";
import { signJwt } from "@Helpers/auth.ts";
import { sha256Bytes } from "@Helpers/health.ts";
import { createNotification } from "@Helpers/notifications.ts";
import { loadSensorAnomalies } from "@Helpers/assistant-retrieval.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import { AccountModel } from "@Models/account.ts";
import { HealthNotificationModel } from "@Models/health-extended.ts";
import {
  AlertThresholdsModel,
  SensorAnomalyModel,
  VehicleImageModel,
} from "@Models/vehicle-monitoring.ts";
import {
  SensorReferenceError,
  type SensorReferenceRequest,
  setSensorReferenceProvider,
} from "@Jobs/sensor-reference.service.ts";
import { syntheticJpeg } from "./fixtures/jpeg.ts";

/* -------------------------------------------------------------------------- */
/* Database                                                                   */
/* -------------------------------------------------------------------------- */

const hasMongod = (() => {
  try {
    return new Deno.Command("mongod", {
      args: ["--version"],
      stdout: "null",
      stderr: "null",
    }).outputSync().success;
  } catch {
    return false;
  }
})();

const ExternalUrl = Deno.env.get("MONITORING_TEST_DATABASE_URL");

const startMongo = async () => {
  if (ExternalUrl) {
    const Url = new URL(ExternalUrl);
    Url.pathname = `/monitoring_it_${crypto.randomUUID().replaceAll("-", "")}`;
    return { url: Url.toString(), stop: async () => {} };
  }

  const Dir = await Deno.makeTempDir({ prefix: "monitoring-mongo-" });
  const Port = 27900 + Math.floor(Math.random() * 800);
  const Process = new Deno.Command("mongod", {
    args: [
      "--dbpath",
      Dir,
      "--port",
      String(Port),
      "--bind_ip",
      "127.0.0.1",
      "--quiet",
    ],
    stdout: "null",
    stderr: "null",
  }).spawn();

  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      (await Deno.connect({ hostname: "127.0.0.1", port: Port })).close();
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  return {
    url: `mongodb://127.0.0.1:${Port}/monitoring_it`,
    stop: async () => {
      try {
        Process.kill("SIGTERM");
        await Process.status;
      } catch {
        // already stopped
      }
      await Deno.remove(Dir, { recursive: true }).catch(() => {});
    },
  };
};

/* -------------------------------------------------------------------------- */
/* HTTP helpers                                                               */
/* -------------------------------------------------------------------------- */

let Host = "";

const call = async (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => {
  const Response = await fetch(
    path.startsWith("http") ? path : `${Host}/api${path}`,
    {
      method,
      headers: {
        accept: "application/json",
        ...(body === undefined
          ? {}
          : { "content-type": "application/json; charset=utf-8" }),
        ...headers,
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    },
  );
  const Text = await Response.text();
  let Json: any = null;
  try {
    Json = Text ? JSON.parse(Text) : null;
  } catch {
    Json = Text;
  }
  return { status: Response.status, body: Json, headers: Response.headers };
};

const code = (response: { body: any }) => response.body?.messages?.[0]?.code;

const uploadImage = async (
  path: string,
  vehicleKey: string,
  bytes: Uint8Array,
  options: { sha?: string; key?: string; headers?: Record<string, string> } =
    {},
) => {
  const Sha = options.sha ?? await sha256Bytes(bytes);
  const Form = new FormData();
  Form.append(
    "image",
    new Blob([bytes as unknown as BlobPart], { type: "image/jpeg" }),
    "vehicle.jpg",
  );
  Form.append("sha256", Sha);
  const Response = await fetch(`${Host}/api${path}/image`, {
    method: "PUT",
    headers: {
      accept: "application/json",
      "idempotency-key": options.key ?? `vehicle-image:${vehicleKey}:${Sha}`,
      ...options.headers,
    },
    body: Form,
  });
  return { status: Response.status, body: (await Response.json()) as any };
};

const setEnv = (values: Record<string, string>) => {
  Env.configuration = { ...Env.getAll(), ...values };
};

/* -------------------------------------------------------------------------- */
/* Test                                                                       */
/* -------------------------------------------------------------------------- */

Deno.test({
  name:
    "Vehicle and live-data monitoring API (VM1–VM12, LM1–LM3) against MongoDB",
  ignore: !ExternalUrl && !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo();

    setEnv({
      DATABASE_CONNECTION_STRING: Mongo.url,
      JWT_SECRET: "monitoring-integration-secret-0123456789abcdef",
      GEMINI_API_KEY: "",
    });

    await Loader.load({ excludeTypes: ["templates", "models"] });
    const Server = createAppServer();
    const { port } = await Server.start();
    Host = `http://localhost:${port}`;

    try {
      /* ---- fixtures ---------------------------------------------------- */

      // A database created before VM3 has the global notification id index.
      await HealthNotificationModel.collection.createIndex(
        { notificationId: 1 },
        { name: "notification_id_unique", unique: true },
      );

      const register = async (vin: string, name: string) =>
        (await call("POST", "/vehicles/", {
          vin,
          vehicle_name: name,
          make: "Honda",
          model: "Accord",
          year: 2020,
        })).body.data.id as string;

      const Ids = await Promise.all([
        register("1HGCM82633A004352", "Vehicle A"),
        register("2HGCM82633A004353", "Vehicle B"),
        register("3HGCM82633A004354", "Vehicle C"),
        register("4HGCM82633A004355", "Vehicle D"),
        register("5HGCM82633A004356", "Vehicle E"),
      ]);
      const [KeyA, KeyB, KeyC, KeyD, KeyE] = Ids.map((id) => `vehicle:${id}`);
      const path = (key: string) =>
        `/health/vehicles/${encodeURIComponent(key)}`;
      const [PathA, PathB, PathC, PathD, PathE] = [KeyA, KeyB, KeyC, KeyD, KeyE]
        .map(path);

      const accounts = await Promise.all(["one", "two"].map(async (name) => {
        const Id = new ObjectId();
        await AccountModel.create({
          _id: Id,
          email: `${name}@example.test`,
          passwordHash: "x".repeat(43),
          passwordSalt: "y".repeat(22),
          displayName: name,
          consent: {
            termsVersion: "1",
            privacyVersion: "1",
            acceptedAt: new Date(),
          },
        } as any);
        return { id: Id, token: await signJwt({ sub: Id.toHexString() }) };
      }));
      const [User1, User2] = accounts;
      await VehicleModel.updateOne({ id: Ids[2] }, {
        $set: { account: User1.id },
      });
      const Owner = { authorization: `Bearer ${User1.token}` };

      const now = Date.now();
      const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

      const alert = (
        vehicleId: string,
        id: string,
        extra: Record<string, unknown> = {},
      ) => ({
        id,
        vehicleId,
        type: "highCoolantTemp",
        severity: "high",
        title: "حرارة المحرك مرتفعة",
        body: "ارتفعت حرارة المحرك إلى 113 °م.",
        createdAt: iso(-60_000),
        dedupeKey: "sensor:coolant_high",
        origin: "local",
        conditionKey: "coolant",
        sensorValue: 113,
        sensorUnit: "°C",
        ...extra,
      });
      const postAlert = (
        pathValue: string,
        body: any,
        headers: Record<string, string> = {
          "idempotency-key": `notification:${body.id}`,
        },
      ) => call("POST", `${pathValue}/notifications`, body, headers);

      /* ---- VM3 --------------------------------------------------------- */

      await t.step(
        "VM3 stores a local alert once and returns it unchanged on replay",
        async () => {
          const Body = alert(KeyA, "n_1", {
            anomaly: {
              sensorKey: "coolant_c",
              type: "aboveRange",
              expectedMax: 105,
              anomalyId: "anomaly:a:1",
            },
            relatedConditionKeys: ["dtc:P0217"],
          });
          const Created = await postAlert(PathA, Body);
          expect(Created.status).toBe(201);
          expect(Created.body.data).toMatchObject({
            id: "n_1",
            vehicleId: KeyA,
            origin: "local",
            dedupeKey: "sensor:coolant_high",
            anomaly: { anomalyId: "anomaly:a:1" },
            relatedConditionKeys: ["dtc:P0217"],
            read: false,
          });

          const Replay = await postAlert(PathA, { ...Body, title: "changed" });
          expect(Replay.status).toBe(200);
          expect(Replay.body.data.title).toBe("حرارة المحرك مرتفعة");

          // The dedupe key repeats after a cooldown: a second alert is stored.
          expect((await postAlert(PathA, alert(KeyA, "n_2"))).status).toBe(201);
        },
      );

      await t.step(
        "VM3 ids are unique per vehicle (legacy global index replaced)",
        async () => {
          const Other = await postAlert(PathB, alert(KeyB, "n_1"));
          expect(Other.status).toBe(201);
          expect(Other.body.data.vehicleId).toBe(KeyB);
          const Indexes = await HealthNotificationModel.collection.indexes();
          expect(
            Indexes.some((index: any) =>
              index.name === "notification_id_unique"
            ),
          ).toBe(false);
          expect(
            Indexes.some((index: any) =>
              index.name === "notification_vehicle_id_unique"
            ),
          ).toBe(true);
        },
      );

      await t.step("VM3 validation", async () => {
        expect((await postAlert(PathA, alert(KeyA, "n_3"), {})).status).toBe(
          400,
        );
        const WrongKey = await postAlert(PathA, alert(KeyA, "n_3"), {
          "idempotency-key": "x",
        });
        expect([WrongKey.status, code(WrongKey)]).toEqual([
          422,
          "IDEMPOTENCY_KEY_MISMATCH",
        ]);
        const Backend = await postAlert(
          PathA,
          alert(KeyA, "n_3", { origin: "backend" }),
        );
        expect([Backend.status, code(Backend)]).toEqual([
          422,
          "INVALID_ORIGIN",
        ]);
        const Mismatch = await postAlert(PathA, alert(KeyB, "n_3"));
        expect([Mismatch.status, code(Mismatch)]).toEqual([
          409,
          "VEHICLE_ID_MISMATCH",
        ]);
        const Future = await postAlert(
          PathA,
          alert(KeyA, "n_3", { createdAt: iso(10 * 60_000) }),
        );
        expect([Future.status, code(Future)]).toEqual([
          422,
          "FUTURE_TIMESTAMP",
        ]);
        const Type = await postAlert(
          PathA,
          alert(KeyA, "n_3", { type: "unknownType" }),
        );
        expect([Type.status, code(Type)]).toEqual([400, "VALIDATION"]);
        const Large = await postAlert(
          PathA,
          alert(KeyA, "n_3", { body: "x".repeat(17 * 1024) }),
        );
        expect([Large.status, code(Large)]).toEqual([413, "PAYLOAD_TOO_LARGE"]);
        const Unknown = await call(
          "POST",
          `${path("vehicle:veh_missing")}/notifications`,
          alert("vehicle:veh_missing", "n"),
        );
        expect(Unknown.status).toBe(404);
      });

      /* ---- VM4 / VM5 / VM2 --------------------------------------------- */

      let SinceBeforeState = "";

      await t.step(
        "VM5 applies forward-only states and skips unknown ids",
        async () => {
          SinceBeforeState = new Date().toISOString();
          await new Promise((resolve) => setTimeout(resolve, 10));

          const Result = await call("PATCH", `${PathA}/notifications`, {
            updates: [
              {
                id: "n_1",
                read: true,
                acknowledgedAt: "2026-12-06T10:21:05.000Z",
              },
              { id: "n_missing", read: true },
              {
                id: "n_1",
                acknowledgedAt: "2026-12-06T11:00:00.000Z",
                read: false,
              },
            ],
          });
          expect(Result.status).toBe(200);
          expect(Result.body.data).toEqual({
            updated: 2,
            skipped: ["n_missing"],
          });

          const Stored = await HealthNotificationModel.findOne({
            vehicleKey: KeyA,
            notificationId: "n_1",
          });
          expect(Stored!.read).toBe(true);
          expect(new Date(Stored!.acknowledgedAt as Date).toISOString()).toBe(
            "2026-12-06T10:21:05.000Z",
          );

          expect(
            (await call("PATCH", `${PathA}/notifications`, { updates: [] }))
              .status,
          ).toBe(400);
          expect(
            (await call("PATCH", `${PathA}/notifications`, {
              updates: Array.from(
                { length: 201 },
                (_, i) => ({ id: `x${i}`, read: true }),
              ),
            })).status,
          ).toBe(400);
        },
      );

      await t.step(
        "VM4 updates one notification; unknown id is 404",
        async () => {
          const Updated = await call("PATCH", `${PathA}/notifications/n_2`, {
            resolvedAt: iso(-1000),
          });
          expect(Updated.status).toBe(200);
          expect(Updated.body.data.resolvedAt).toBe(iso(-1000));
          const Missing = await call("PATCH", `${PathA}/notifications/nope`, {
            read: true,
          });
          expect([Missing.status, code(Missing)]).toEqual([404, "NOT_FOUND"]);
        },
      );

      await t.step(
        "VM2 lists new items and items whose state changed since",
        async () => {
          await createNotification({
            vehicleKey: KeyA,
            type: "healthScoreDropped",
            severity: "medium",
            title: "انخفاض مؤشر الصحة",
            body: "",
            dedupeKey: "score:drop:1",
            link: null,
          });

          const All = await call("GET", `${PathA}/notifications`);
          expect(All.status).toBe(200);
          expect(
            All.body.data.map((item: any) => item.id).filter((id: string) =>
              id.startsWith("n_")
            ).sort(),
          ).toEqual(["n_1", "n_2"]);
          expect(
            All.body.data.find((item: any) =>
              item.type === "healthScoreDropped"
            ).origin,
          )
            .toBe("backend");

          // n_1 and n_2 were created before `since` but changed after it.
          const Since = await call(
            "GET",
            `${PathA}/notifications?since=${
              encodeURIComponent(SinceBeforeState)
            }`,
          );
          expect(Since.body.data.map((item: any) => item.id)).toEqual(
            expect.arrayContaining(["n_1", "n_2"]),
          );

          const Limited = await call("GET", `${PathA}/notifications?limit=1`);
          expect(Limited.body.data.length).toBe(1);
          expect((await call("GET", `${PathA}/notifications?limit=201`)).status)
            .toBe(400);
          const BadSince = await call(
            "GET",
            `${PathA}/notifications?since=yesterday`,
          );
          expect([BadSince.status, code(BadSince)]).toEqual([
            400,
            "INVALID_SINCE",
          ]);
        },
      );

      /* ---- VM6 / VM7 --------------------------------------------------- */

      await t.step(
        "VM6/VM7 preferences: null, save, last writer wins, validation",
        async () => {
          expect(
            (await call("GET", `${PathA}/notification-preferences`)).body.data,
          ).toBeNull();

          const Preferences = (updatedAt: string, sound = true) => ({
            vehicleId: KeyA,
            enabledTypes: { abnormalReading: true, baselineDeviation: false },
            autoDtcScan: true,
            sensorMonitoring: true,
            backgroundMonitoring: false,
            delivery: {
              systemNotifications: true,
              sound,
              vibration: true,
              minSystemSeverity: "high",
              reminderMinutes: 15,
            },
            updatedAt,
          });

          const Saved = await call(
            "PUT",
            `${PathA}/notification-preferences`,
            Preferences(iso(-1000)),
          );
          expect(Saved.status).toBe(200);
          expect(Saved.body.data).toMatchObject({
            vehicleId: KeyA,
            sensorMonitoring: true,
          });

          const Older = await call(
            "PUT",
            `${PathA}/notification-preferences`,
            Preferences(iso(-5000), false),
          );
          expect(Older.status).toBe(200);
          expect(Older.body.data.delivery.sound).toBe(true);

          const Read = await call("GET", `${PathA}/notification-preferences`);
          expect(Read.body.data.updatedAt).toBe(iso(-1000));

          const Bad = await call("PUT", `${PathA}/notification-preferences`, {
            ...Preferences(iso(0)),
            delivery: { ...Preferences(iso(0)).delivery, reminderMinutes: 7 },
          });
          expect([Bad.status, code(Bad)]).toEqual([400, "VALIDATION"]);
          const Mismatch = await call(
            "PUT",
            `${PathA}/notification-preferences`,
            {
              ...Preferences(iso(0)),
              vehicleId: KeyB,
            },
          );
          expect([Mismatch.status, code(Mismatch)]).toEqual([
            409,
            "VEHICLE_ID_MISMATCH",
          ]);
        },
      );

      /* ---- VM8 / VM9 --------------------------------------------------- */

      await t.step(
        "VM8/VM9 thresholds: null, save, range and order errors, reset",
        async () => {
          expect((await call("GET", `${PathB}/alert-thresholds`)).body.data)
            .toBeNull();

          const Saved = await call("PUT", `${PathB}/alert-thresholds`, {
            vehicleId: KeyB,
            userThresholds: { lowFuelPct: 20, coolantHighC: 116 },
            updatedAt: iso(-1000),
          });
          expect(Saved.status).toBe(200);
          expect(Saved.body.data).toMatchObject({
            vehicleId: KeyB,
            manufacturerThresholds: null,
            userThresholds: { lowFuelPct: 20, coolantHighC: 116 },
          });

          const Range = await call("PUT", `${PathB}/alert-thresholds`, {
            vehicleId: KeyB,
            userThresholds: { highVoltageV: 20 },
            updatedAt: iso(0),
          });
          expect([Range.status, code(Range)]).toEqual([422, "THRESHOLD_RANGE"]);
          const Order = await call("PUT", `${PathB}/alert-thresholds`, {
            vehicleId: KeyB,
            userThresholds: { oilTempHighC: 150, oilTempCriticalC: 140 },
            updatedAt: iso(0),
          });
          expect([Order.status, code(Order)]).toEqual([422, "THRESHOLD_ORDER"]);

          const Reset = await call("PUT", `${PathB}/alert-thresholds`, {
            vehicleId: KeyB,
            userThresholds: null,
            updatedAt: iso(0),
          });
          expect(Reset.body.data.userThresholds).toBeNull();
        },
      );

      /* ---- VM10 / VM11 / VM12 ------------------------------------------ */

      await t.step(
        "VM10–VM12 image upload, signed download, replace and restore",
        async () => {
          const First = syntheticJpeg({ width: 1280, height: 720 });
          const FirstSha = await sha256Bytes(First);

          const Uploaded = await uploadImage(PathA, KeyA, First);
          expect(Uploaded.status).toBe(200);
          expect(Uploaded.body.data).toMatchObject({
            vehicleId: KeyA,
            source: "custom",
            sha256: FirstSha,
            contentType: "image/jpeg",
            sizeBytes: First.byteLength,
            width: 1280,
            height: 720,
          });
          const Url = Uploaded.body.data.customImageUrl as string;
          expect(
            new Date(Uploaded.body.data.urlExpiresAt).getTime() - Date.now(),
          )
            .toBeLessThanOrEqual(900_000);

          // Same key and bytes: no new version.
          const Replay = await uploadImage(PathA, KeyA, First);
          expect(Replay.body.data.version).toBe(Uploaded.body.data.version);

          // The signed URL works without a token and serves the exact bytes.
          const Download = await fetch(Url);
          expect(Download.status).toBe(200);
          expect(Download.headers.get("content-type")).toBe("image/jpeg");
          expect(Download.headers.get("cache-control")).toBe(
            "private, max-age=900",
          );
          expect(
            await sha256Bytes(new Uint8Array(await Download.arrayBuffer())),
          ).toBe(FirstSha);

          const Tampered = await fetch(
            Url.replace(/signature=[0-9a-f]{4}/, "signature=0000"),
          );
          expect(Tampered.status).toBe(403);
          await Tampered.body?.cancel();
          const OtherVehicle = await fetch(
            Url.replace(encodeURIComponent(KeyA), encodeURIComponent(KeyB)),
          );
          expect(OtherVehicle.status).toBe(403);
          await OtherVehicle.body?.cancel();

          const Fetched = await call("GET", `${PathA}/image`);
          expect(Fetched.body.data).toMatchObject({
            source: "custom",
            sha256: FirstSha,
          });

          // Replace: the previous URL stops working; the old bytes are kept 24 h.
          const Second = syntheticJpeg({
            width: 960,
            height: 540,
            metadata: true,
          });
          const Replaced = await uploadImage(PathA, KeyA, Second);
          expect(Replaced.status).toBe(200);
          expect(Number(Replaced.body.data.version)).toBeGreaterThan(
            Number(Uploaded.body.data.version),
          );
          // EXIF/comment segments were stripped, so the stored hash differs.
          expect(Replaced.body.data.sha256).toBe(
            await sha256Bytes(syntheticJpeg({ width: 960, height: 540 })),
          );
          const Old = await fetch(Url);
          expect(Old.status).toBe(404);
          await Old.body?.cancel();
          expect(
            await VehicleImageModel.countDocuments({
              vehicleKey: KeyA,
              current: true,
            }),
          ).toBe(1);
          const Previous = await VehicleImageModel.findOne({
            vehicleKey: KeyA,
            current: false,
          });
          expect(Previous!.expiresAt).toBeInstanceOf(Date);

          // Restore the default image.
          const Deleted = await call("DELETE", `${PathA}/image`);
          expect(Deleted.status).toBe(200);
          const Default = await call("GET", `${PathA}/image`);
          expect(Default.body.data).toMatchObject({
            source: "default",
            customImageUrl: null,
            vehicleId: KeyA,
          });
          const Gone = await fetch(Replaced.body.data.customImageUrl);
          expect(Gone.status).toBe(404);
          await Gone.body?.cancel();
          expect((await call("DELETE", `${PathA}/image`)).status).toBe(200);
        },
      );

      await t.step("VM10 rejects bad uploads", async () => {
        const Jpeg = syntheticJpeg();
        const Hash = await uploadImage(PathB, KeyB, Jpeg, {
          sha: "a".repeat(64),
        });
        expect([Hash.status, Hash.body.messages[0].code]).toEqual([
          422,
          "HASH_MISMATCH",
        ]);

        const Gif = new TextEncoder().encode("GIF89a" + "x".repeat(100));
        const NotJpeg = await uploadImage(PathB, KeyB, Gif);
        expect([NotJpeg.status, NotJpeg.body.messages[0].code]).toEqual([
          415,
          "UNSUPPORTED_MEDIA_TYPE",
        ]);

        const Small = await uploadImage(
          PathB,
          KeyB,
          syntheticJpeg({ width: 100, height: 100 }),
        );
        expect([Small.status, Small.body.messages[0].code]).toEqual([
          422,
          "IMAGE_DIMENSIONS",
        ]);

        const Broken = await uploadImage(
          PathB,
          KeyB,
          syntheticJpeg({ eoi: false }),
        );
        expect([Broken.status, Broken.body.messages[0].code]).toEqual([
          422,
          "IMAGE_DECODE_FAILED",
        ]);

        const Big = new Uint8Array(2 * 1024 * 1024 + 10);
        Big.set([0xFF, 0xD8, 0xFF]);
        const TooLarge = await uploadImage(PathB, KeyB, Big);
        expect([TooLarge.status, TooLarge.body.messages[0].code]).toEqual([
          413,
          "IMAGE_TOO_LARGE",
        ]);

        const NoKey = await uploadImage(PathB, KeyB, Jpeg, { key: "" });
        expect(NoKey.status).toBe(400);

        const Json = await call("PUT", `${PathB}/image`, { image: "x" }, {
          "idempotency-key": "k",
        });
        expect(Json.status).toBe(415);
      });

      /* ---- LM1 / LM2 --------------------------------------------------- */

      const AnomalyId = `anomaly:${KeyA}:coolant:1765098000000000:0`;
      const anomaly = (extra: Record<string, unknown> = {}) => ({
        id: AnomalyId,
        vehicleId: KeyA,
        sensorKey: "coolant_c",
        pid: 5,
        conditionKey: "coolant",
        anomalyType: "aboveRange",
        severity: "high",
        maxSeverity: "high",
        status: "confirmed",
        firstDetectedAt: iso(-400_000),
        lastDetectedAt: iso(-300_000),
        durationSeconds: 100,
        unit: "°C",
        minValue: 113,
        maxValue: 116,
        averageValue: 114.2,
        valueCount: 20,
        relatedDtcs: ["P0217"],
        relatedScanId: "scan_auto_1",
        notificationIds: ["n_1"],
        occurrences: 1,
        ...extra,
      });
      const putAnomaly = (body: any, id = AnomalyId, base = PathA) =>
        call("PUT", `${base}/sensor-anomalies/${encodeURIComponent(id)}`, body);

      await t.step(
        "LM1 records an episode, updates it and enforces the status order",
        async () => {
          const Created = await putAnomaly(anomaly());
          expect(Created.status).toBe(200);
          expect(Created.body.data).toMatchObject({
            id: AnomalyId,
            status: "confirmed",
            vehicleId: KeyA,
          });

          const Escalated = await putAnomaly(anomaly({
            status: "escalated",
            severity: "critical",
            maxSeverity: "critical",
            lastDetectedAt: iso(-200_000),
            maxValue: 124,
            occurrences: 2,
            notificationIds: ["n_1", "n_2"],
          }));
          expect(Escalated.body.data).toMatchObject({
            status: "escalated",
            maxValue: 124,
          });

          expect(
            (await putAnomaly(
              anomaly({ status: "persistent", maxSeverity: "critical" }),
            )).status,
          )
            .toBe(200);

          const Recovered = await putAnomaly(anomaly({
            status: "recovered",
            severity: "high",
            maxSeverity: "critical",
            recoveredAt: iso(-100_000),
            lastDetectedAt: iso(-110_000),
          }));
          expect(Recovered.body.data.status).toBe("recovered");

          const Regress = await putAnomaly(
            anomaly({ status: "escalated", maxSeverity: "critical" }),
          );
          expect([Regress.status, code(Regress)]).toEqual([
            409,
            "STATUS_REGRESSION",
          ]);
          expect(
            (await SensorAnomalyModel.findOne({ anomalyId: AnomalyId }))!
              .status,
          ).toBe("recovered");

          const IdMismatch = await putAnomaly(anomaly(), "anomaly:other");
          expect([IdMismatch.status, code(IdMismatch)]).toEqual([
            409,
            "ID_MISMATCH",
          ]);
          const VehicleMismatch = await putAnomaly(
            anomaly({ vehicleId: KeyB }),
          );
          expect([VehicleMismatch.status, code(VehicleMismatch)]).toEqual([
            409,
            "VEHICLE_ID_MISMATCH",
          ]);
          const Type = await putAnomaly(
            anomaly({ id: "anomaly:x", anomalyType: "spike" }),
            "anomaly:x",
          );
          expect(Type.status).toBe(422);
          const Future = await putAnomaly(
            anomaly({
              id: "anomaly:y",
              firstDetectedAt: iso(10 * 60_000),
              lastDetectedAt: iso(11 * 60_000),
            }),
            "anomaly:y",
          );
          expect([Future.status, code(Future)]).toEqual([
            422,
            "FUTURE_TIMESTAMP",
          ]);
        },
      );

      await t.step(
        "LM2 lists episodes newest first with status and since filters",
        async () => {
          const Second = `anomaly:${KeyA}:fuel_trim_lean:1765098100000000:1`;
          await putAnomaly(
            anomaly({
              id: Second,
              sensorKey: "ltft_pct",
              conditionKey: "fuel_trim_lean",
              anomalyType: "gradualChange",
              severity: "low",
              maxSeverity: "low",
              status: "persistent",
              firstDetectedAt: iso(-60_000),
              lastDetectedAt: iso(-30_000),
              unit: "%",
              relatedDtcs: [],
            }),
            Second,
          );

          const All = await call("GET", `${PathA}/sensor-anomalies`);
          expect(All.body.data.map((item: any) => item.id)).toEqual([
            Second,
            AnomalyId,
          ]);
          const Open = await call(
            "GET",
            `${PathA}/sensor-anomalies?status=open`,
          );
          expect(Open.body.data.map((item: any) => item.id)).toEqual([Second]);
          const Recovered = await call(
            "GET",
            `${PathA}/sensor-anomalies?status=recovered`,
          );
          expect(Recovered.body.data.length).toBe(1);
          const Since = await call(
            "GET",
            `${PathA}/sensor-anomalies?since=${
              encodeURIComponent(iso(-50_000))
            }`,
          );
          expect(Since.body.data.map((item: any) => item.id)).toEqual([Second]);
          expect(
            (await call("GET", `${PathA}/sensor-anomalies?limit=1`)).body.data
              .length,
          ).toBe(1);
          expect((await call("GET", `${PathB}/sensor-anomalies`)).body.data)
            .toEqual([]);
          const BadSince = await call(
            "GET",
            `${PathA}/sensor-anomalies?since=x`,
          );
          expect([BadSince.status, code(BadSince)]).toEqual([
            400,
            "INVALID_SINCE",
          ]);
          expect(
            (await call("GET", `${PathA}/sensor-anomalies?status=closed`))
              .status,
          ).toBe(400);
        },
      );

      await t.step(
        "assistant source #14 returns this vehicle's episodes only",
        async () => {
          const A = await loadSensorAnomalies(KeyA, { latest: 10 });
          expect(A.evidence.map((item) => item.type)).toEqual([
            "sensor_anomaly",
            "sensor_anomaly",
          ]);
          expect(A.evidence[0].id).toContain("fuel_trim_lean"); // open first
          expect(JSON.stringify(A.blocks[0].data)).toContain(
            "not a continuous log",
          );
          expect((await loadSensorAnomalies(KeyB, { latest: 10 })).evidence)
            .toEqual([]);
        },
      );

      /* ---- LM3 --------------------------------------------------------- */

      const Requests: SensorReferenceRequest[] = [];
      const suggestBody = (vehicleId: string) => ({
        vehicleId,
        supportedSensors: ["coolant_c", "rpm", "ltft_pct"],
        protocol: "can",
      });
      const suggest = (base: string, key: string) =>
        call("POST", `${base}/sensor-reference/suggest`, suggestBody(key), {
          "idempotency-key": `sensor-reference:${key}`,
        });

      await t.step(
        "LM3 without a configured model returns data: null",
        async () => {
          const Result = await suggest(PathB, KeyB);
          expect(Result.status).toBe(200);
          expect(Result.body.data).toBeNull();
        },
      );

      await t.step(
        "LM3 validates, stores and reuses a suggestion; VM8 returns it as aiSuggested",
        async () => {
          setSensorReferenceProvider({
            suggest: (request) => {
              Requests.push(request);
              return Promise.resolve({
                modelName: "scripted",
                output: {
                  thresholds: {
                    coolantWarnC: 108,
                    coolantHighC: 114,
                    coolantCriticalC: 122,
                    lowFuelPct: 25,
                  },
                  ranges: [
                    {
                      sensorKey: "coolant_c",
                      normalMin: 85,
                      normalMax: 105,
                      unit: "°C",
                      condition: "warm",
                      confidence: 0.7,
                    },
                    { sensorKey: "rpm", normalMin: 900, normalMax: 650 },
                    { sensorKey: "maf_gps", normalMin: 2, normalMax: 5 },
                  ],
                },
              });
            },
          });

          const Result = await suggest(PathA, KeyA);
          expect(Result.status).toBe(200);
          expect(Result.body.data).toMatchObject({
            vehicleId: KeyA,
            thresholds: {
              coolantWarnC: 108,
              coolantHighC: 114,
              coolantCriticalC: 122,
            },
            model: "scripted",
          });
          expect(Result.body.data.thresholds.lowFuelPct).toBeUndefined();
          expect(Result.body.data.ranges.map((range: any) => range.sensorKey))
            .toEqual(["coolant_c"]);

          // Profile and sensor keys only: no VIN, no identity.
          expect(Requests[0]).toEqual({
            vehicle: { make: "Honda", model: "Accord", year: 2020 },
            supportedSensors: ["coolant_c", "rpm", "ltft_pct"],
            protocol: "can",
          });
          expect(JSON.stringify(Requests[0])).not.toContain("HGCM");

          const Again = await suggest(PathA, KeyA);
          expect(Again.body.data).toEqual(Result.body.data);
          expect(Requests.length).toBe(1);

          const Thresholds = await call("GET", `${PathA}/alert-thresholds`);
          expect(Thresholds.body.data.aiSuggested).toEqual(Result.body.data);
          expect(Thresholds.body.data.manufacturerThresholds).toBeNull();

          const Mismatch = await call(
            "POST",
            `${PathA}/sensor-reference/suggest`,
            suggestBody(KeyB),
          );
          expect([Mismatch.status, code(Mismatch)]).toEqual([
            409,
            "VEHICLE_ID_MISMATCH",
          ]);
        },
      );

      await t.step(
        "LM3 provider failure is 503 AI_UNAVAILABLE; the limit is 5 per day",
        async () => {
          setSensorReferenceProvider({
            suggest: () =>
              Promise.reject(new SensorReferenceError("AI_UNAVAILABLE")),
          });
          const Failed = await suggest(PathD, KeyD);
          expect([Failed.status, code(Failed)]).toEqual([
            503,
            "AI_UNAVAILABLE",
          ]);
          expect(Failed.headers.get("retry-after")).toBe("600");
          expect(
            await AlertThresholdsModel.countDocuments({ vehicleKey: KeyD }),
          ).toBe(0);

          for (let index = 0; index < 4; index++) await suggest(PathD, KeyD);
          const Limited = await suggest(PathD, KeyD);
          expect([Limited.status, code(Limited)]).toEqual([
            429,
            "RATE_LIMITED",
          ]);
          expect(Number(Limited.headers.get("retry-after"))).toBeGreaterThan(0);
          setSensorReferenceProvider(null);
        },
      );

      /* ---- VM1 --------------------------------------------------------- */

      const automaticScan = (
        id: string,
        command = "AUTO 03/07/0A",
        details: any = {},
      ) => ({
        id,
        vehicleId: KeyE,
        mode: "dtcScan",
        status: "completed",
        readOnly: true,
        startedAt: iso(-5000),
        completedAt: iso(-5000),
        vin: "5HGCM82633A004356",
        dtcCodes: ["P0217"],
        pendingCodes: [],
        permanentCodes: [],
        odometerKm: 120500,
        odometerSource: "ecu",
        rawRecords: [{
          id: `raw-${id}`,
          command,
          rawResponse: "OBDH 03: 7E8 04 43 01 02 17",
          decodedSummary: "P0217",
          recordedAt: iso(-5000),
          source: "ecu",
          quality: "good",
        }],
        details: {
          trigger: "automatic",
          intervalSeconds: 60,
          modes: ["03", "07", "0A"],
          changes: { appeared: ["P0217"], resolved: [], statusChanges: [] },
          dtcs: [{
            code: "P0217",
            state: "stored",
            sourceMode: "03",
            ecuId: "7E8",
          }],
          ...details,
        },
        notes: "فحص تلقائي دوري (قراءة فقط).",
        vehicleSnapshot: {
          vin: "5HGCM82633A004356",
          vehicle_name: "Vehicle E",
        },
        sensorReadings: [],
      });

      await t.step(
        "VM1 automatic sessions: AUTO reads accepted, clearing rejected, details checked",
        async () => {
          const Saved = await call(
            "POST",
            `${PathE}/scans`,
            automaticScan("scan-auto-1"),
          );
          expect(Saved.status).toBe(201);
          expect(Saved.body.data).toMatchObject({
            id: "scan-auto-1",
            vehicleId: KeyE,
            vin: "5HGCM82633A004356",
            details: { trigger: "automatic" },
          });

          const Dtcs = await call("GET", `${PathE}/dtcs`);
          expect(JSON.stringify(Dtcs.body)).toContain("P0217");

          const Clear = await call(
            "POST",
            `${PathE}/scans`,
            automaticScan("scan-auto-2", "AUTO 04"),
          );
          expect([Clear.status, code(Clear)]).toEqual([422, "NOT_READ_ONLY"]);
          const Uds = await call(
            "POST",
            `${PathE}/scans`,
            automaticScan("scan-auto-3", "14 FF FF FF"),
          );
          expect([Uds.status, code(Uds)]).toEqual([422, "NOT_READ_ONLY"]);
          const Details = await call(
            "POST",
            `${PathE}/scans`,
            automaticScan("scan-auto-4", "AUTO 03", { modes: ["04"] }),
          );
          expect([Details.status, code(Details)]).toEqual([400, "VALIDATION"]);
        },
      );

      await t.step(
        "VM1 automatic sessions are limited to 2 per minute per vehicle",
        async () => {
          // Only scan-auto-1 counted so far: rejected sessions fail validation
          // before the limit is checked.
          const Second = await call(
            "POST",
            `${PathE}/scans`,
            automaticScan("scan-auto-5"),
          );
          expect(Second.status).toBe(201);
          const Third = await call(
            "POST",
            `${PathE}/scans`,
            automaticScan("scan-auto-6"),
          );
          expect([Third.status, code(Third)]).toEqual([429, "RATE_LIMITED"]);
        },
      );

      /* ---- Ownership and deletion -------------------------------------- */

      await t.step(
        "ownership: an owned vehicle is 403 for anonymous and other users",
        async () => {
          const Anonymous = await call("GET", `${PathC}/sensor-anomalies`);
          expect([Anonymous.status, code(Anonymous)]).toEqual([
            403,
            "FORBIDDEN",
          ]);
          const Other = await call("GET", `${PathC}/notifications`, undefined, {
            authorization: `Bearer ${User2.token}`,
          });
          expect(Other.status).toBe(403);
          const Allowed = await call(
            "GET",
            `${PathC}/notifications`,
            undefined,
            Owner,
          );
          expect(Allowed.status).toBe(200);
          const Created = await postAlert(PathC, alert(KeyC, "n_c"), {
            ...Owner,
            "idempotency-key": "notification:n_c",
          });
          expect(Created.status).toBe(201);
          const Stored = await HealthNotificationModel.findOne({
            vehicleKey: KeyC,
            notificationId: "n_c",
          });
          expect(String(Stored!.account)).toBe(User1.id.toHexString());
          expect(
            (await call("GET", `${PathC}/image`, undefined, {
              authorization: "Bearer bad",
            })).status,
          )
            .toBe(401);
        },
      );

      await t.step(
        "deleting a vehicle (H7) deletes its monitoring data",
        async () => {
          expect((await call("DELETE", PathA)).status).toBe(204);
          for (
            const Model of [
              HealthNotificationModel,
              SensorAnomalyModel,
              VehicleImageModel,
              AlertThresholdsModel,
            ]
          ) {
            expect(await (Model as any).countDocuments({ vehicleKey: KeyA }))
              .toBe(0);
          }
          expect(
            await HealthNotificationModel.countDocuments({ vehicleKey: KeyB }),
          ).toBe(1);
        },
      );
    } finally {
      setSensorReferenceProvider(null);
      await Server.end().catch(() => {});
      await Mongo.stop();
    }
  },
});

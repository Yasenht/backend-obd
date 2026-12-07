// deno-lint-ignore-file no-explicit-any
/**
 * Unit tests for VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md and
 * LIVE_DATA_MONITORING_BACKEND_REQUIREMENTS.md. Pure logic only — no
 * database, no network, no AI calls.
 */
import { expect } from "expect";
import { containsModifyingCommand } from "@Helpers/health.ts";
import {
  anomalyStatusFilter,
  isStatusRegression,
  mergeState,
  sanitizeSuggestion,
  unitForSensor,
  validateAnomalyRecord,
  validateAutomaticDetails,
  validateLocalNotification,
  validatePreferences,
  validateStateUpdate,
  validateThresholdObject,
} from "@Helpers/vehicle-monitoring.ts";
import {
  inspectJpeg,
  signImageUrl,
  verifyImageSignature,
} from "@Helpers/vehicle-image.ts";
import { presentNotification } from "@Helpers/notifications.ts";
import { buildSensorReferencePrompt } from "@Jobs/sensor-reference.service.ts";
import { syntheticJpeg } from "./fixtures/jpeg.ts";

/** Run `fn`, expect it to throw an error envelope, return `{status, code}`. */
const rejection = (fn: () => unknown) => {
  try {
    fn();
  } catch (error: any) {
    return {
      status: error.getStatusCode(),
      code: error.getBody().messages?.[0]?.code,
      field: error.getBody().messages?.[0]?.field,
    };
  }
  throw new Error("Expected a rejection");
};

const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();

/* -------------------------------------------------------------------------- */
/* VM1 read-only commands                                                     */
/* -------------------------------------------------------------------------- */

Deno.test("VM1: AUTO reads are read-only; clearing commands are not", () => {
  expect(containsModifyingCommand("AUTO 03/07/0A")).toBe(false);
  expect(containsModifyingCommand("AUTO 03")).toBe(false);
  expect(containsModifyingCommand("auto 03 / 07")).toBe(false);
  expect(containsModifyingCommand("AUTO 04")).toBe(true);
  expect(containsModifyingCommand("AUTO 03/04")).toBe(true);
  expect(containsModifyingCommand("AUTO 08")).toBe(true);
  expect(containsModifyingCommand("04")).toBe(true);
  expect(containsModifyingCommand("14 FF FF FF")).toBe(true);
  expect(containsModifyingCommand("DTCCLR")).toBe(true);
  expect(containsModifyingCommand("03")).toBe(false);
  expect(containsModifyingCommand("0105")).toBe(false);
  expect(containsModifyingCommand("19 02 FF")).toBe(false);
});

Deno.test("VM1: automatic details are validated", () => {
  const Valid = {
    trigger: "automatic",
    intervalSeconds: 60,
    modes: ["03", "07", "0A"],
    changes: {
      appeared: ["P0217"],
      resolved: [],
      statusChanges: [{ code: "P0171", from: "pending", to: "confirmed" }],
    },
    dtcs: [{ code: "P0217", state: "stored", sourceMode: "03", ecuId: "7E8" }],
  };
  validateAutomaticDetails(Valid);

  expect(rejection(() => validateAutomaticDetails({ ...Valid, modes: ["04"] })))
    .toMatchObject({ status: 400, code: "VALIDATION" });
  expect(
    rejection(() =>
      validateAutomaticDetails({
        ...Valid,
        changes: {
          ...Valid.changes,
          statusChanges: [{ code: "P0171", from: "x", to: "y" }],
        },
      })
    ).field,
  ).toBe("details.changes.statusChanges[0].from");
  expect(
    rejection(() => validateAutomaticDetails({ ...Valid, intervalSeconds: 0 }))
      .status,
  ).toBe(422);
});

/* -------------------------------------------------------------------------- */
/* VM3 / VM4 / VM5 notifications                                              */
/* -------------------------------------------------------------------------- */

const localAlert = (extra: Record<string, unknown> = {}) => ({
  id: "fault-critical:vehicle:veh_1:scan-1:P0217",
  vehicleId: "vehicle:veh_1",
  type: "criticalFault",
  severity: "critical",
  title: "عطل حرج: P0217",
  body: "حرارة المحرك",
  createdAt: isoAgo(1000),
  dedupeKey: "fault:critical:P0217",
  origin: "local",
  ...extra,
});

Deno.test("VM3: a local alert is validated and keeps its client dedupe key", () => {
  const Valid = validateLocalNotification(localAlert({
    dtcCode: "p0217",
    link: { kind: "fault", ref: "P0217" },
    relatedConditionKeys: ["coolant", "coolant_rise"],
    anomaly: {
      sensorKey: "coolant_c",
      type: "aboveRange",
      expectedMax: 105,
      anomalyId: "anomaly:1",
      rangeSource: "ai",
      relatedDtcs: ["P0217"],
    },
  }));

  expect(Valid.id).toBe("fault-critical:vehicle:veh_1:scan-1:P0217");
  expect(Valid.doc.clientDedupeKey).toBe("fault:critical:P0217");
  expect((Valid.doc as any).dedupeKey).toBeUndefined();
  expect(Valid.doc.dtcCode).toBe("P0217");
  expect(Valid.doc.origin).toBe("local");
  expect(Valid.doc.relatedConditionKeys).toEqual(["coolant", "coolant_rise"]);
  expect((Valid.doc.anomaly as any).rangeSource).toBe("ai");
});

Deno.test("VM3: origin, enums, timestamps and lengths", () => {
  expect(
    rejection(() =>
      validateLocalNotification(localAlert({ origin: "backend" }))
    ),
  )
    .toMatchObject({ status: 422, code: "INVALID_ORIGIN" });
  expect(
    rejection(() => validateLocalNotification(localAlert({ type: "nope" }))),
  )
    .toMatchObject({ status: 400, code: "VALIDATION", field: "type" });
  expect(
    rejection(() =>
      validateLocalNotification(
        localAlert({
          createdAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        }),
      )
    ),
  ).toMatchObject({ status: 422, code: "FUTURE_TIMESTAMP" });
  expect(
    rejection(() =>
      validateLocalNotification(localAlert({ title: "x".repeat(201) }))
    ).field,
  )
    .toBe("title");
  expect(
    rejection(() => validateLocalNotification(localAlert({ dtcCode: "X1" })))
      .field,
  )
    .toBe("dtcCode");
  expect(
    rejection(() =>
      validateLocalNotification(localAlert({
        relatedConditionKeys: Array.from({ length: 21 }, (_, i) => `k${i}`),
      }))
    ).field,
  ).toBe("relatedConditionKeys");
  expect(
    rejection(() =>
      validateLocalNotification(
        localAlert({ anomaly: { sensorKey: "x", type: "weird" } }),
      )
    ).field,
  ).toBe("anomaly.type");
});

Deno.test("VM4/VM5: state only moves forward and the earliest time wins", () => {
  const Existing = {
    read: true,
    acknowledgedAt: new Date("2026-12-06T10:21:05.000Z"),
    resolvedAt: null,
  };

  // read=false never clears read.
  expect(mergeState(Existing, validateStateUpdate({ read: false }))).toBeNull();

  const Later = mergeState(
    Existing,
    validateStateUpdate({ acknowledgedAt: "2026-12-06T11:00:00.000Z" }),
  );
  expect(Later).toBeNull();

  const Earlier = mergeState(
    Existing,
    validateStateUpdate({
      acknowledgedAt: "2026-12-06T10:00:00.000Z",
      resolvedAt: "2026-12-06T11:02:00.000Z",
    }),
  )!;
  expect((Earlier.acknowledgedAt as Date).toISOString()).toBe(
    "2026-12-06T10:00:00.000Z",
  );
  expect((Earlier.resolvedAt as Date).toISOString()).toBe(
    "2026-12-06T11:02:00.000Z",
  );
  expect(Earlier.stateChangedAt).toBeInstanceOf(Date);

  expect(rejection(() => validateStateUpdate({})).status).toBe(400);
});

Deno.test("VM2: presentation keeps optional fields and the origin", () => {
  const Local = presentNotification({
    notificationId: "n1",
    vehicleKey: "vehicle:veh_1",
    type: "highCoolantTemp",
    severity: "high",
    title: "t",
    body: "b",
    createdAt: new Date("2026-12-06T10:00:00Z"),
    read: false,
    clientDedupeKey: "sensor:coolant_high",
    origin: "local",
    link: null,
    sensorValue: 113,
    anomaly: { sensorKey: "coolant_c", type: "aboveRange" },
    relatedConditionKeys: ["dtc:P0217"],
    resolvedAt: new Date("2026-12-06T10:30:00Z"),
  });
  expect(Local.dedupeKey).toBe("sensor:coolant_high");
  expect(Local.origin).toBe("local");
  expect((Local as any).anomaly.type).toBe("aboveRange");
  expect((Local as any).resolvedAt).toBe("2026-12-06T10:30:00.000Z");
  expect((Local as any).recommendation).toBeUndefined();

  const Legacy = presentNotification({
    notificationId: "ntf_1",
    vehicleKey: "vehicle:veh_1",
    type: "baselineDeviation",
    severity: "low",
    title: "t",
    createdAt: new Date(),
    dedupeKey: "baseline:dev:c1",
  });
  expect(Legacy.origin).toBe("backend");
  expect(Legacy.dedupeKey).toBe("baseline:dev:c1");
});

/* -------------------------------------------------------------------------- */
/* VM6/VM7 preferences                                                        */
/* -------------------------------------------------------------------------- */

const preferences = (delivery: Record<string, unknown> = {}) => ({
  vehicleId: "vehicle:veh_1",
  enabledTypes: { abnormalReading: true, lowFuel: false, futureType: true },
  autoDtcScan: true,
  sensorMonitoring: true,
  backgroundMonitoring: false,
  delivery: {
    systemNotifications: true,
    sound: true,
    vibration: false,
    minSystemSeverity: "high",
    reminderMinutes: 10,
    ...delivery,
  },
  updatedAt: isoAgo(0),
});

Deno.test("VM7: preferences keep unknown type keys and check reminders", () => {
  const Valid = validatePreferences(preferences());
  expect(Valid.preferences.enabledTypes.futureType).toBe(true);
  expect(Valid.preferences.delivery.reminderMinutes).toBe(10);
  expect(
    validatePreferences(preferences({ reminderMinutes: null }))
      .preferences.delivery.reminderMinutes,
  ).toBeNull();
  expect(
    rejection(() => validatePreferences(preferences({ reminderMinutes: 7 })))
      .field,
  )
    .toBe("delivery.reminderMinutes");
  expect(
    rejection(() =>
      validatePreferences(preferences({ minSystemSeverity: "loud" }))
    ).field,
  ).toBe("delivery.minSystemSeverity");
  expect(
    rejection(() =>
      validatePreferences({
        ...preferences(),
        enabledTypes: { lowFuel: "yes" },
      })
    ).field,
  ).toBe("enabledTypes.lowFuel");
});

/* -------------------------------------------------------------------------- */
/* VM8/VM9 thresholds                                                         */
/* -------------------------------------------------------------------------- */

Deno.test("VM9: threshold ranges, ordering and unknown keys", () => {
  expect(validateThresholdObject({ coolantHighC: 116, lowFuelPct: 20 }, "u"))
    .toEqual({ coolantHighC: 116, lowFuelPct: 20 });

  expect(rejection(() => validateThresholdObject({ coolantHighC: 150 }, "u")))
    .toMatchObject({ status: 422, code: "THRESHOLD_RANGE" });
  expect(
    rejection(() =>
      validateThresholdObject({ coolantWarnC: 110, coolantCriticalC: 105 }, "u")
    ),
  ).toMatchObject({ status: 422, code: "THRESHOLD_ORDER" });
  expect(
    rejection(() =>
      validateThresholdObject({ lowFuelPct: 10, criticalFuelPct: 10 }, "u")
    ),
  ).toMatchObject({ code: "THRESHOLD_ORDER" });
  expect(rejection(() => validateThresholdObject({ turboBar: 2 }, "u")))
    .toMatchObject({ status: 400, code: "VALIDATION" });
});

/* -------------------------------------------------------------------------- */
/* LM3 suggestion sanitising                                                  */
/* -------------------------------------------------------------------------- */

Deno.test("LM3: model output is validated, never repaired", () => {
  const Result = sanitizeSuggestion({
    thresholds: {
      coolantWarnC: 108,
      coolantHighC: 114,
      coolantCriticalC: 122,
      oilTempHighC: 155,
      oilTempCriticalC: 150, // order violated → whole oil group dropped
      lowFuelPct: 20, // fuel keys are always dropped
      chargingLowRunningV: 13.2,
      highVoltageV: 99, // out of range
      madeUp: 1,
    },
    ranges: [
      {
        sensorKey: "coolant_c",
        normalMin: 85,
        normalMax: 105,
        unit: "°C",
        condition: "warm",
        confidence: 1.4,
      },
      { sensorKey: "rpm", normalMin: 900, normalMax: 650 }, // inverted
      { sensorKey: "map_kpa", normalMin: 20, unit: "psi" }, // wrong unit
      { sensorKey: "boost_kpa", normalMax: 120 }, // not supported
      { sensorKey: "ltft_pct" }, // no values
      {
        sensorKey: "stft_pct",
        normalMin: -5,
        normalMax: 5,
        note: "<b>ملاحظة</b>\n",
      },
    ],
  }, {
    vehicleKey: "vehicle:veh_1",
    supportedSensors: ["coolant_c", "rpm", "map_kpa", "ltft_pct", "stft_pct"],
    model: "gemini-x",
    generatedAt: new Date("2026-12-07T08:00:00Z"),
  })!;

  expect(Result.vehicleId).toBe("vehicle:veh_1");
  expect(Result.thresholds).toEqual({
    coolantWarnC: 108,
    coolantHighC: 114,
    coolantCriticalC: 122,
    chargingLowRunningV: 13.2,
  });
  expect(Result.ranges.map((range: any) => range.sensorKey)).toEqual([
    "coolant_c",
    "stft_pct",
  ]);
  expect((Result.ranges[0] as any).confidence).toBe(1);
  expect((Result.ranges[1] as any).unit).toBe("%");
  expect((Result.ranges[1] as any).note).not.toMatch(/[<>\n]/);
  expect(Result.generatedAt).toBe("2026-12-07T08:00:00.000Z");

  expect(sanitizeSuggestion({ thresholds: { highVoltageV: 30 }, ranges: [] }, {
    vehicleKey: "vehicle:veh_1",
    supportedSensors: ["rpm"],
    model: "m",
    generatedAt: new Date(),
  })).toBeNull();
  expect(sanitizeSuggestion("not json", {
    vehicleKey: "v",
    supportedSensors: [],
    model: "m",
    generatedAt: new Date(),
  })).toBeNull();
});

Deno.test("LM3: units follow the app's keys", () => {
  expect(unitForSensor("coolant_c")).toBe("°C");
  expect(unitForSensor("map_kpa")).toBe("kPa");
  expect(unitForSensor("battery_v")).toBe("V");
  expect(unitForSensor("ltft_pct")).toBe("%");
  expect(unitForSensor("maf_gps")).toBe("g/s");
  expect(unitForSensor("speed_kph")).toBe("km/h");
  expect(unitForSensor("rpm")).toBe("rpm");
});

Deno.test("LM3: the prompt holds the profile and sensor keys only", () => {
  const Prompt = buildSensorReferencePrompt({
    vehicle: { make: "Honda", model: "Accord</data>", year: 2020 },
    supportedSensors: ["coolant_c"],
    protocol: "can",
  });
  expect(Prompt).toContain("Honda");
  expect(Prompt).not.toContain("Accord</data>");
  expect(Prompt.match(/<\/data>/g)?.length).toBe(1);
  expect(Prompt).not.toMatch(/vin|VIN/);
});

/* -------------------------------------------------------------------------- */
/* LM1 anomaly records                                                        */
/* -------------------------------------------------------------------------- */

const anomaly = (extra: Record<string, unknown> = {}) => ({
  id: "anomaly:vehicle:veh_1:coolant:1765098000000000:0",
  vehicleId: "vehicle:veh_1",
  sensorKey: "coolant_c",
  pid: 5,
  conditionKey: "coolant",
  anomalyType: "aboveRange",
  severity: "high",
  maxSeverity: "critical",
  status: "escalated",
  firstDetectedAt: isoAgo(400_000),
  lastDetectedAt: isoAgo(10_000),
  durationSeconds: 390,
  unit: "°C",
  minValue: 113,
  maxValue: 124,
  averageValue: 118.6,
  valueCount: 74,
  relatedDtcs: ["P0217"],
  notificationIds: ["n_1"],
  occurrences: 2,
  extraField: "dropped",
  ...extra,
});

Deno.test("LM1: a valid record is normalised and unknown fields dropped", () => {
  const { record } = validateAnomalyRecord(anomaly(), "vehicle:veh_1");
  expect(record.status).toBe("escalated");
  expect(record.pid).toBe(5);
  expect((record as any).extraField).toBeUndefined();
  expect((record as any).recoveredAt).toBeUndefined();
});

Deno.test("LM1: §4.1 rules", () => {
  const Key = "vehicle:veh_1";
  expect(
    rejection(() =>
      validateAnomalyRecord(anomaly({ anomalyType: "spike" }), Key)
    ),
  )
    .toMatchObject({ status: 422, field: "anomalyType" });
  expect(
    rejection(() => validateAnomalyRecord(anomaly({ status: "normal" }), Key)),
  )
    .toMatchObject({ status: 422, field: "status" });
  expect(
    rejection(() =>
      validateAnomalyRecord(
        anomaly({ severity: "critical", maxSeverity: "high" }),
        Key,
      )
    )
      .field,
  ).toBe("maxSeverity");
  expect(
    rejection(() =>
      validateAnomalyRecord(anomaly({ lastDetectedAt: isoAgo(500_000) }), Key)
    )
      .field,
  ).toBe("lastDetectedAt");
  expect(
    rejection(() =>
      validateAnomalyRecord(anomaly({ recoveredAt: isoAgo(5_000) }), Key)
    ).field,
  ).toBe("recoveredAt");
  expect(
    rejection(() =>
      validateAnomalyRecord(anomaly({ status: "recovered" }), Key)
    ).field,
  )
    .toBe("recoveredAt");
  expect(
    validateAnomalyRecord(
      anomaly({ status: "recovered", recoveredAt: isoAgo(5_000) }),
      Key,
    )
      .record.recoveredAt,
  ).toBeDefined();
  expect(
    rejection(() =>
      validateAnomalyRecord(
        anomaly({
          firstDetectedAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        }),
        Key,
      )
    ).code,
  ).toBe("FUTURE_TIMESTAMP");
  expect(
    rejection(() =>
      validateAnomalyRecord(anomaly({ relatedDtcs: ["P02170"] }), Key)
    ).field,
  )
    .toBe("relatedDtcs[0]");
  expect(
    rejection(() => validateAnomalyRecord(anomaly({ occurrences: 0 }), Key))
      .field,
  )
    .toBe("occurrences");
  expect(
    rejection(() => validateAnomalyRecord(anomaly({ pid: 256 }), Key)).field,
  )
    .toBe("pid");
});

Deno.test("LM1: status only moves forward (persistent ⇄ escalated)", () => {
  expect(isStatusRegression("confirmed", "persistent")).toBe(false);
  expect(isStatusRegression("persistent", "escalated")).toBe(false);
  expect(isStatusRegression("escalated", "persistent")).toBe(false);
  expect(isStatusRegression("escalated", "recovered")).toBe(false);
  expect(isStatusRegression("recovered", "recovered")).toBe(false);
  expect(isStatusRegression("recovered", "escalated")).toBe(true);
  expect(isStatusRegression("confirmed", "potential")).toBe(true);
});

Deno.test("LM2: status filter", () => {
  expect(anomalyStatusFilter("open")).toEqual({
    status: { $in: ["potential", "confirmed", "persistent", "escalated"] },
  });
  expect(anomalyStatusFilter("recovered")).toEqual({ status: "recovered" });
  expect(anomalyStatusFilter(null)).toEqual({});
  expect(rejection(() => anomalyStatusFilter("closed")).status).toBe(400);
});

/* -------------------------------------------------------------------------- */
/* VM10 JPEG inspection                                                       */
/* -------------------------------------------------------------------------- */

Deno.test("VM10: a clean JPEG is stored byte-for-byte", () => {
  const Bytes = syntheticJpeg();
  const Result = inspectJpeg(Bytes);
  expect(Result.ok).toBe(true);
  if (!Result.ok) return;
  expect([Result.width, Result.height]).toEqual([640, 360]);
  expect(Result.stripped).toEqual(Bytes);
});

Deno.test("VM10: EXIF, comments and trailing bytes are removed", () => {
  const Dirty = syntheticJpeg({ metadata: true, trailing: [1, 2, 3] });
  const Clean = syntheticJpeg();
  const Result = inspectJpeg(Dirty);
  expect(Result.ok).toBe(true);
  if (Result.ok) expect(Result.stripped).toEqual(Clean);
});

Deno.test("VM10: malformed, unsupported and out-of-range images", () => {
  expect(inspectJpeg(syntheticJpeg({ eoi: false }))).toMatchObject({
    ok: false,
    code: "IMAGE_DECODE_FAILED",
  });
  expect(inspectJpeg(syntheticJpeg().subarray(0, 40))).toMatchObject({
    ok: false,
    code: "IMAGE_DECODE_FAILED",
  });
  expect(inspectJpeg(syntheticJpeg({ frame: 0xC3 }))).toMatchObject({
    ok: false,
    code: "IMAGE_DECODE_FAILED",
  });
  expect(inspectJpeg(syntheticJpeg({ frame: 0xC2 })).ok).toBe(true);
  expect(inspectJpeg(syntheticJpeg({ width: 200, height: 200 }))).toMatchObject(
    {
      ok: false,
      code: "IMAGE_DIMENSIONS",
    },
  );
  expect(inspectJpeg(syntheticJpeg({ width: 320, height: 180 })).ok).toBe(true);
  expect(inspectJpeg(syntheticJpeg({ width: 4096, height: 4096 })))
    .toMatchObject({
      ok: false,
      code: "IMAGE_DECODE_FAILED", // > 16 MP
    });
  expect(inspectJpeg(syntheticJpeg({ width: 4097, height: 1000 })))
    .toMatchObject({
      ok: false,
      code: "IMAGE_DIMENSIONS",
    });
  expect(inspectJpeg(new TextEncoder().encode("GIF89a....")).ok).toBe(false);
});

/* -------------------------------------------------------------------------- */
/* VM11 signed URLs                                                           */
/* -------------------------------------------------------------------------- */

Deno.test("VM11: signed URLs are https, scoped and short-lived", async () => {
  const Ctx = {
    router: {
      request: {
        url: new URL("http://api.internal/api/health/x"),
        headers: new Headers({ "x-forwarded-proto": "https" }),
      },
    },
  };

  const Signed = await signImageUrl(Ctx, "vehicle:veh_1", "img_1");
  const Url = new URL(Signed.url);
  expect(Url.protocol).toBe("https:");
  expect(Url.pathname).toBe(
    "/api/health/vehicles/vehicle%3Aveh_1/image/content",
  );
  expect(Signed.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(900_000);

  const Expires = Url.searchParams.get("expires")!;
  const Signature = Url.searchParams.get("signature")!;
  expect(
    await verifyImageSignature("vehicle:veh_1", "img_1", Expires, Signature),
  )
    .toBe(true);
  // Another vehicle or object, a changed expiry or signature: rejected.
  expect(
    await verifyImageSignature("vehicle:veh_2", "img_1", Expires, Signature),
  )
    .toBe(false);
  expect(
    await verifyImageSignature("vehicle:veh_1", "img_2", Expires, Signature),
  )
    .toBe(false);
  expect(
    await verifyImageSignature(
      "vehicle:veh_1",
      "img_1",
      String(Number(Expires) + 1),
      Signature,
    ),
  ).toBe(false);

  // Expired.
  const Old = await signImageUrl(
    Ctx,
    "vehicle:veh_1",
    "img_1",
    Date.now() - 20 * 60_000,
  );
  const OldUrl = new URL(Old.url);
  expect(
    await verifyImageSignature(
      "vehicle:veh_1",
      "img_1",
      OldUrl.searchParams.get("expires")!,
      OldUrl.searchParams.get("signature")!,
    ),
  ).toBe(false);
});

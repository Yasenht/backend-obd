// deno-lint-ignore-file no-explicit-any
/**
 * BACKEND_API_REQUIREMENTS.md §5 — server-side insights:
 *  N1–N3  multi-session AI analysis
 *  N4–N6  Vehicle Health Score
 *  N7–N8  baseline collections and comparison
 */
import {
  BaseController,
  Controller,
  Get,
  type IRequestContext,
  type IRoute,
  Post,
  Response,
} from "@Core/common/mod.ts";
import { type RouterContext, Status } from "oak";

import { DiagnosticScanModel } from "@Models/health.ts";
import {
  BaselineCollectionModel,
  HealthScoreModel,
  MultiSessionAnalysisModel,
} from "@Models/health-extended.ts";
import { guard } from "@Helpers/access-guard.ts";
import {
  decodePathValue,
  fail,
  getAccountId,
  isDuplicateKeyError,
  normalizeDtcCodes,
  scopeVehicleAccount,
} from "@Helpers/health.ts";
import {
  assertSameVehicle,
  ensureVehicleProfile,
  hashBody,
  isPlainObject,
  KB,
  MB,
  queryParams,
  readIntParam,
  readJsonBody,
  readPage,
  reject,
  resolveIdempotencyKey,
  resolveVehicle,
  runIdempotent,
} from "@Helpers/health-api.ts";
import {
  validateBaselineBatch,
  validateMultiSessionRequest,
} from "@Helpers/health-validators.ts";
import { assertAnalysisQuota } from "@Helpers/ai-limits.ts";
import { evaluateHealthScore, presentScore } from "@Helpers/health-score.ts";
import { applyCollection, buildBaselineComparison } from "@Helpers/baseline.ts";
import { createNotification } from "@Helpers/notifications.ts";
import {
  isRunningInProcess,
  presentAnalysis,
  runAnalysis,
} from "@Jobs/multi-session-analysis.service.ts";

/** How long N1 waits for the model before answering 202. */
const SyncWaitMs = 25_000;
/** A processing analysis not updated for this long is considered stalled. */
const StalledMs = 10 * 60 * 1000;
/** §11: stricter limit for AI endpoints. */
const MaxAnalysesPerHour = 10;

const sleep = (ms: number) =>
  new Promise<false>((resolve) => setTimeout(() => resolve(false), ms));

/** Restart an analysis whose run was lost (e.g. the server restarted). */
const resumeIfStalled = async (doc: any) => {
  if (doc.status !== "pending" && doc.status !== "processing") return doc;
  if (isRunningInProcess(doc.analysisId)) return doc;
  if (Date.now() - new Date(doc.updatedAt).getTime() < StalledMs) return doc;

  if ((doc.attempts ?? 0) >= 3) {
    await MultiSessionAnalysisModel.updateOne(
      { analysisId: doc.analysisId },
      {
        $set: {
          status: "failed",
          error: "تعذر إكمال التحليل بعد عدة محاولات؛ يرجى إرسال طلب جديد.",
        },
      },
    );
  } else {
    runAnalysis(doc.analysisId).catch(console.error);
  }

  return await MultiSessionAnalysisModel.findOne({
    analysisId: doc.analysisId,
  }) ?? doc;
};

const respondWithAnalysis = (doc: any) => {
  const Data = presentAnalysis(doc);

  if (doc.status === "completed" || doc.status === "failed") {
    return Response.statusCode(Status.OK).data(Data);
  }

  return Response.statusCode(Status.Accepted)
    .header("Retry-After", "5")
    .data(Data);
};

/**
 * Prefer stored scan data when the submitted session differs from what the
 * server holds (N1), and say so in `limitations`.
 */
const reconcileWithStoredScans = async (vehicleKey: string, request: any) => {
  const Ids = request.sessions.map((session: any) => String(session.id));
  const Stored = await DiagnosticScanModel.find({
    vehicleKey,
    scanId: { $in: Ids },
  });
  const ById = new Map(Stored.map((scan: any) => [scan.scanId, scan]));
  const Limitations: string[] = [];
  const Missing: string[] = [];

  for (const Session of request.sessions) {
    const Scan: any = ById.get(String(Session.id));

    if (!Scan) {
      Missing.push(String(Session.id));
      continue;
    }

    for (const Field of ["dtcCodes", "pendingCodes", "permanentCodes"]) {
      const Submitted = normalizeDtcCodes(
        Array.isArray(Session[Field]) ? (Session[Field] as string[]) : [],
      ).sort();
      const Server = normalizeDtcCodes(Scan[Field] ?? []).sort();

      if (Submitted.join() !== Server.join()) {
        Session[Field] = Server;
        Limitations.push(
          `الجلسة ${Session.id}: استُخدمت أكواد ${Field} المخزنة على الخادم لاختلافها عن المرسلة.`,
        );
      }
    }
  }

  if (Missing.length) {
    Limitations.push(
      `جلسات غير مخزنة على الخادم (تحليلها يعتمد على بيانات التطبيق فقط): ${
        Missing.join("، ")
      }.`,
    );
  }

  return Limitations;
};

@Controller("/health/", {
  name: "healthInsights",
  middlewares: [guard(), scopeVehicleAccount()],
})
export default class HealthInsightsController extends BaseController {
  /* ---------------------------------------------------------------------- */
  /* N1–N3 Multi-session analysis                                           */
  /* ---------------------------------------------------------------------- */

  @Post("/vehicles/:vehicleId/analysis/multi-session")
  public submitAnalysis(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Raw = await readJsonBody(ctx, 2 * MB);
        const Valid = validateMultiSessionRequest(Raw);

        resolveIdempotencyKey(ctx, Valid.requestId, "requestId");
        await assertSameVehicle(Raw.vehicleId, Vehicle, "vehicleId");

        if (isPlainObject(Raw.vehicle)) {
          await assertSameVehicle(
            Raw.vehicle.vehicleId,
            Vehicle,
            "vehicle.vehicleId",
          );
        }

        const BodyHash = await hashBody(Raw);

        const replay = async (existing: any) => {
          if (existing.bodyHash !== BodyHash) {
            return fail(
              Status.Conflict,
              "IDEMPOTENCY_KEY_REUSED",
              "This requestId was already used with a different request body.",
              "requestId",
            );
          }

          return respondWithAnalysis(await resumeIfStalled(existing));
        };

        const Existing = await MultiSessionAnalysisModel.findOne({
          vehicleKey: Vehicle.key,
          requestId: Valid.requestId,
        });

        if (Existing) return await replay(Existing);

        const RecentCount = await MultiSessionAnalysisModel.countDocuments({
          vehicleKey: Vehicle.key,
          createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
        });

        if (RecentCount >= MaxAnalysesPerHour) {
          return fail(
            Status.TooManyRequests,
            "RATE_LIMITED",
            "تم بلوغ الحد الأقصى للتحليلات لهذه المركبة خلال الساعة. حاول لاحقاً.",
          ).header("Retry-After", "600");
        }

        await assertAnalysisQuota(ctx);
        await ensureVehicleProfile(ctx, Vehicle);

        const ServerLimitations = await reconcileWithStoredScans(
          Vehicle.key,
          Raw,
        );

        // Identifiers are not kept with the analysis request (§11).
        const Request = {
          ...Raw,
          vehicle: isPlainObject(Raw.vehicle)
            ? {
              make: Raw.vehicle.make ?? null,
              model: Raw.vehicle.model ?? null,
              year: Raw.vehicle.year ?? null,
            }
            : {},
          serverLimitations: ServerLimitations,
        };

        const AnalysisId = `an_${
          crypto.randomUUID().replaceAll("-", "").slice(0, 24)
        }`;

        try {
          await MultiSessionAnalysisModel.create({
            analysisId: AnalysisId,
            vehicleKey: Vehicle.key,
            ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
            requestId: Valid.requestId,
            bodyHash: BodyHash,
            status: "pending",
            language: Valid.language,
            sessionIds: Valid.sessionIds,
            request: JSON.parse(JSON.stringify(Request)),
          });
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;

          const Concurrent = await MultiSessionAnalysisModel.findOne({
            vehicleKey: Vehicle.key,
            requestId: Valid.requestId,
          });

          if (Concurrent) return await replay(Concurrent);
          throw error;
        }

        const Job = runAnalysis(AnalysisId);
        Job.catch((error) =>
          console.error(`Analysis ${AnalysisId} crashed:`, error)
        );

        await Promise.race([
          Job.then(() => true, () => true),
          sleep(SyncWaitMs),
        ]);

        const Doc = await MultiSessionAnalysisModel.findOne({
          analysisId: AnalysisId,
        });

        return respondWithAnalysis(Doc);
      },
    };
  }

  @Get("/vehicles/:vehicleId/analysis/:analysisId")
  public getAnalysis(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);

        const Doc = await MultiSessionAnalysisModel.findOne({
          vehicleKey: Vehicle.key,
          analysisId: decodePathValue(ctx.router.params.analysisId),
        });

        if (!Doc) {
          return fail(Status.NotFound, "NOT_FOUND", "Analysis not found.");
        }

        const Current = await resumeIfStalled(Doc);
        const Data = presentAnalysis(Current);
        const Pending = Current.status === "pending" ||
          Current.status === "processing";

        const Result = Response.statusCode(Status.OK).data(Data);
        return Pending ? Result.header("Retry-After", "5") : Result;
      },
    };
  }

  @Get("/vehicles/:vehicleId/analysis")
  public listAnalyses(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Page = readPage(ctx);
        const Filter = { vehicleKey: Vehicle.key };

        const [Results, Total] = await Promise.all([
          MultiSessionAnalysisModel.find(Filter)
            .sort({ generatedAt: -1, createdAt: -1 })
            .skip(Page.offset)
            .limit(Page.limit),
          MultiSessionAnalysisModel.countDocuments(Filter),
        ]);

        return Response.data({
          results: Results.map((doc: any) =>
            presentAnalysis(doc, { summary: true })
          ),
          totalCount: Total,
        });
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* N4–N6 Health score                                                     */
  /* ---------------------------------------------------------------------- */

  @Post("/vehicles/:vehicleId/health-score/evaluate")
  public evaluateScore(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Raw = await readJsonBody(ctx, 16 * KB);

        if (
          typeof Raw.requestId !== "string" || !Raw.requestId.trim() ||
          Raw.requestId.length > 200
        ) {
          return fail(
            422,
            "INVALID_FIELD",
            "requestId is required (≤ 200 characters).",
            "requestId",
          );
        }

        if (
          Raw.latestScanId !== undefined && Raw.latestScanId !== null &&
          (typeof Raw.latestScanId !== "string" || !Raw.latestScanId.trim())
        ) {
          return fail(
            422,
            "INVALID_FIELD",
            "latestScanId must be a non-empty string.",
            "latestScanId",
          );
        }

        const Key = resolveIdempotencyKey(ctx, Raw.requestId, "requestId");
        const LatestScanId = Raw.latestScanId?.trim() ?? null;

        if (
          LatestScanId &&
          !(await DiagnosticScanModel.exists({
            vehicleKey: Vehicle.key,
            scanId: LatestScanId,
          }))
        ) {
          return fail(
            Status.Conflict,
            "SCAN_NOT_FOUND_FOR_VEHICLE",
            "latestScanId does not reference a stored scan of this vehicle.",
            "latestScanId",
          );
        }

        return await runIdempotent(
          {
            vehicleKey: Vehicle.key,
            scope: "health-score",
            key: Key,
            body: Raw,
          },
          async () => {
            await ensureVehicleProfile(ctx, Vehicle);

            return {
              status: Status.OK,
              data: await evaluateHealthScore(Vehicle.key, Vehicle.key, {
                latestScanId: LatestScanId,
                requestId: Raw.requestId,
                account: getAccountId(ctx),
              }),
            };
          },
        );
      },
    };
  }

  @Get("/vehicles/:vehicleId/health-score")
  public currentScore(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Latest = await HealthScoreModel.findOne({
          vehicleKey: Vehicle.key,
        }).sort({ generatedAt: -1 });

        // No score yet is `data: null`, never 404 (§2.4).
        return Response.data(presentScore(Latest) as any);
      },
    };
  }

  @Get("/vehicles/:vehicleId/health-score/history")
  public scoreHistory(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Limit = readIntParam(queryParams(ctx), "limit", {
          min: 1,
          max: 500,
          fallback: 30,
        });

        // Evaluations with insufficient data never become points.
        const Filter = {
          vehicleKey: Vehicle.key,
          insufficientData: false,
          overallScore: { $type: "number" },
        };

        const [Docs, Total] = await Promise.all([
          HealthScoreModel.find(Filter as any)
            .sort({ generatedAt: -1 })
            .limit(Limit),
          HealthScoreModel.countDocuments(Filter as any),
        ]);

        return Response.data({
          results: Docs.reverse().map((doc: any) => ({
            at: new Date(doc.generatedAt).toISOString(),
            score: doc.overallScore,
          })),
          totalCount: Total,
        });
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* N7–N8 Baseline                                                         */
  /* ---------------------------------------------------------------------- */

  @Post("/vehicles/:vehicleId/baseline/collections")
  public submitBaselineCollection(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Raw = await readJsonBody(ctx, 1 * MB);
        const Valid = validateBaselineBatch(Raw);

        await assertSameVehicle(Raw.vehicleId, Vehicle, "vehicleId");

        const Key = resolveIdempotencyKey(
          ctx,
          Valid.collectionId,
          "collectionId",
        );

        return await runIdempotent(
          {
            vehicleKey: Vehicle.key,
            scope: "baseline-collection",
            key: Key,
            body: Raw,
          },
          async () => {
            const BodyHash = await hashBody(Raw);
            const Filter = {
              vehicleKey: Vehicle.key,
              collectionId: Valid.collectionId,
            };

            const replay = async (existing: any) => {
              // collectionId is a natural key: never apply a window twice.
              if ((await hashBody(existing.payload)) !== BodyHash) {
                reject(
                  Status.Conflict,
                  "IDEMPOTENCY_KEY_REUSED",
                  "This collectionId was already submitted with different data.",
                  "collectionId",
                );
              }

              return {
                status: Status.OK,
                data: {
                  collectionId: existing.collectionId,
                  accepted: true,
                  baselineVersion: typeof existing.baselineVersion === "number"
                    ? String(existing.baselineVersion)
                    : null,
                  status: existing.outcome,
                },
              };
            };

            const Existing = await BaselineCollectionModel.findOne(Filter);
            if (Existing) return await replay(Existing);

            await ensureVehicleProfile(ctx, Vehicle);

            let Collection;

            try {
              Collection = await BaselineCollectionModel.create({
                ...Filter,
                ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
                windowStartedAt: Valid.windowStartedAt,
                generatedAt: Valid.generatedAt,
                payload: Raw,
                baselineVersion: null,
                outcome: "stored",
              });
            } catch (error) {
              if (!isDuplicateKeyError(error)) throw error;
              const Concurrent = await BaselineCollectionModel.findOne(Filter);
              if (Concurrent) return await replay(Concurrent);
              throw error;
            }

            const Outcome = await applyCollection(
              Vehicle.key,
              Collection,
              getAccountId(ctx),
            );

            await BaselineCollectionModel.updateOne(Filter, {
              $set: {
                baselineVersion: Outcome.baselineVersion,
                outcome: Outcome.status,
              },
            });

            const Significant = Outcome.deviations.filter((item) =>
              item.severity === "high" || item.severity === "medium"
            );

            if (Significant.length) {
              await createNotification({
                vehicleKey: Vehicle.key,
                account: getAccountId(ctx),
                type: "baselineDeviation",
                severity: Significant.some((item) => item.severity === "high")
                  ? "high"
                  : "medium",
                title: "انحراف عن خط الأساس",
                body: `${Significant.length} قراءة تنحرف عن المرجع: ${
                  Significant.slice(0, 3).map((item) =>
                    `${item.sensorKey} (${item.condition})`
                  ).join("، ")
                }.`,
                dedupeKey: `baseline:dev:${Valid.collectionId}`,
                link: { kind: "baseline", ref: Vehicle.key },
              });
            }

            return {
              status: Status.Created,
              data: {
                collectionId: Valid.collectionId,
                accepted: true,
                baselineVersion: Outcome.baselineVersion === null
                  ? null
                  : String(Outcome.baselineVersion),
                status: Outcome.status,
              },
            };
          },
        );
      },
    };
  }

  @Get("/vehicles/:vehicleId/baseline")
  public getBaseline(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);

        return Response.data(
          await buildBaselineComparison(Vehicle.key, Vehicle.key) as any,
        );
      },
    };
  }
}

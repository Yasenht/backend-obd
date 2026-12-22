import {
  BaseController,
  Controller,
  Env,
  Get,
  type IRequestContext,
  type IRoute,
  Post,
  Response,
  Versioned,
} from "@Core/common/mod.ts";
import { type RouterContext, Status } from "oak";
import { AnalyzeDtcModel, InputAnalyzeDtcSchema } from "@Models/analyze-dtc.ts";

import {
  dtcModelName,
  GeminiDtcService,
  generateDtcAnalysis,
} from "@Jobs/gemini-dtc.service.ts";
import {
  analyzeDtcRequest,
  MongoDtcCache,
} from "@Jobs/dtc-analysis.service.ts";
import { assertAnalysisQuota } from "@Helpers/ai-limits.ts";
import { guard, requireBodyVehicle } from "@Helpers/access-guard.ts";
import { normalizeDtcRequest } from "@Helpers/dtc-output.ts";
import { KB, readJsonBody } from "@Helpers/health-api.ts";
import { fail } from "@Helpers/health.ts";

import { responseValidator } from "@Core/common/validators.ts";

/** §12.6: maximum request body. */
const MaxBodyBytes = 256 * KB;

/** E3-A: `DTC_ANALYSIS_PROMPT=legacy` restores the previous prompt. */
const usesLegacyPrompt = async () =>
  (await Env.get("DTC_ANALYSIS_PROMPT", true))?.trim().toLowerCase() ===
    "legacy";

@Controller("/analyze/dtc/", {
  name: "analyzeDtc",
  middlewares: [guard()],
})
export default class AnalyzeDtcController extends BaseController {
  @Post("/")
  public create(route: IRoute) {
    const BodySchema = InputAnalyzeDtcSchema;

    return new Versioned().add(
      "1.0.0",
      {
        shape: () => ({
          body: BodySchema.toSample(),

          return: responseValidator(
            AnalyzeDtcModel.getSchema(),
          ).toSample(),
        }),

        handler: async (
          ctx: IRequestContext<
            RouterContext<string>
          >,
        ) => {
          // Unknown fields are ignored, never rejected (§3.1).
          const Body = await BodySchema.validate(
            await readJsonBody(ctx, MaxBodyBytes),
            {
              name: `${route.scope}.body`,
              deepOptions: { allowUnexpectedProps: true },
            },
          );

          // A vehicle named here is checked like one in a path (§4.2).
          if (Body.vehicleId) {
            await requireBodyVehicle(ctx, Body.vehicleId, "dtc.read");
          }

          // An empty list means "no codes were submitted", which is not
          // evidence that the vehicle is healthy (BACKEND_API_REQUIREMENTS E2).
          const Codes = Array.from(
            new Set(
              Body.codes.map((code) => code.trim().toUpperCase()),
            ),
          );

          if (Codes.length === 0) {
            return Response
              .statusCode(Status.OK)
              .data({
                success: true,

                codes: [],

                status: "no_codes_submitted",

                title: "لم تُرسل رموز أعطال",

                description:
                  "لم تُرسل أي رموز أعطال للتحليل. هذا لا يعني أن المركبة سليمة؛ قد تكون هناك أنظمة لم تُقرأ.",

                totalFaults: 0,

                faults: [],
              });
          }

          if (!(await usesLegacyPrompt())) {
            const Result = await analyzeDtcRequest(
              normalizeDtcRequest(Body),
              {
                model: generateDtcAnalysis,
                modelName: await dtcModelName(),
                cache: MongoDtcCache,
                admit: () => assertAnalysisQuota(ctx),
              },
            );

            return Result.ok
              ? Response.statusCode(Status.OK).data(Result.data)
              : fail(Result.status, Result.code, Result.message);
          }

          await assertAnalysisQuota(ctx);

          const gemini = new GeminiDtcService();

          const faults = [];

          for (const code of Codes) {
            try {
              if (!/^[PBCU][0-9A-F]{4}$/.test(code)) {
                faults.push({
                  code,
                  success: false,
                  error: "رمز العطل غير صالح",
                });
                continue;
              }
              const analysis = await gemini.analyzeDtc(code);

              faults.push({
                ...analysis,

                success: true,

                severityPercentage: Math.min(
                  100,
                  Math.max(0, analysis.severityPercentage),
                ),

                confidence: Math.min(
                  1,
                  Math.max(0, analysis.confidence),
                ),
              });
            } catch {
              faults.push({
                code,
                success: false,
                error: "تعذر تحليل رمز العطل",
              });
            }
          }
          const Analyzed = faults.filter((fault) => fault.success).length;
          const Failed = faults.length - Analyzed;

          // Codes were reported by the vehicle either way; the status says
          // whether the explanations could be produced.
          return Response
            .statusCode(Status.OK)
            .data({
              success: true,

              codes: Codes,

              status: Analyzed === 0
                ? "analysis_failed"
                : Failed
                ? "partially_analyzed"
                : "faults_found",

              title: Analyzed === 0
                ? "تعذر تحليل رموز الأعطال"
                : "تم اكتشاف أعطال",

              description: Failed
                ? `تم تحليل ${Analyzed} من ${faults.length} رمز عطل؛ تعذر تحليل ${Failed}.`
                : `تم تحليل ${faults.length} رمز عطل في السيارة.`,

              analyzedCount: Analyzed,

              failedCount: Failed,

              totalFaults: faults.length,

              faults,
            });
        },
      },
    );
  }
  @Get("/healthy")
  public check() {
    return new Versioned().add(
      "1.0.0",
      {
        handler: () => {
          return Response
            .statusCode(Status.OK)
            .data({
              status: "success",
              message: "Server is awake and healthy",
            });
        },
      },
    );
  }
}

// deno-lint-ignore-file no-explicit-any
/**
 * 3D_VIRTUAL_GARAGE_BACKEND_REQUIREMENTS.md and
 * CARIMAGES_API_BACKEND_REQUIREMENTS.md against the real HTTP server and a
 * throwaway MongoDB. CarImagesAPI and its CDN are stand-ins: nothing leaves
 * the machine. The reply shape of the 3D endpoint is not documented; the
 * stand-in uses the documented `watermarked` and `fallback` flags and one
 * link, as the server expects.
 */
import "../index.d.ts";
import { expect } from "expect";
import { Env, Loader, Store } from "@Core/common/mod.ts";
import { createAppServer } from "@Core/server.ts";
import { hasMongod, startMongo } from "./fixtures/mongo.ts";
import { createSignedIn } from "./fixtures/accounts.ts";
import { RateCounterModel } from "@Models/account.ts";
import {
  GarageModelChunkModel,
  GarageModelModel,
  GarageModelRequestModel,
  ProviderLookupModel,
  ProviderModelMapModel,
  ProviderUsageModel,
} from "@Models/garage.ts";
import { inspectGlb } from "@Helpers/glb.ts";
import {
  chooseGeneration,
  verifyFileSignature,
} from "@Helpers/garage-library.ts";
import { sha256Bytes } from "@Helpers/health.ts";

/** A small valid GLB with `triangles` triangles. */
const makeGlb = (
  options: {
    triangles?: number;
    extensions?: string[];
    uri?: string;
    padding?: number;
  } = {},
) => {
  const Triangles = options.triangles ?? 12;
  const Bin = new Uint8Array(Math.ceil((options.padding ?? 36) / 4) * 4);
  const Json: any = {
    asset: { version: "2.0" },
    buffers: [{
      byteLength: Bin.byteLength,
      ...(options.uri ? { uri: options.uri } : {}),
    }],
    accessors: [{ count: Triangles * 3, componentType: 5126, type: "VEC3" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    ...(options.extensions ? { extensionsUsed: options.extensions } : {}),
  };
  let Text = JSON.stringify(Json);
  while (Text.length % 4) Text += " ";
  const JsonBytes = new TextEncoder().encode(Text);
  const Total = 12 + 8 + JsonBytes.byteLength + 8 + Bin.byteLength;
  const Out = new Uint8Array(Total);
  const View = new DataView(Out.buffer);
  View.setUint32(0, 0x46546c67, true);
  View.setUint32(4, 2, true);
  View.setUint32(8, Total, true);
  View.setUint32(12, JsonBytes.byteLength, true);
  View.setUint32(16, 0x4e4f534a, true);
  Out.set(JsonBytes, 20);
  const BinAt = 20 + JsonBytes.byteLength;
  View.setUint32(BinAt, Bin.byteLength, true);
  View.setUint32(BinAt + 4, 0x004e4942, true);
  Out.set(Bin, BinAt + 8);
  return Out;
};

const Key = "ci_test_key_0123456789";
const Secret = "test-secret-value-never-logged";

const generation = (slug: string, name: string, from: number, to: number) => ({
  slug,
  name,
  year_start: from,
  year_end: to,
  body_type: "hatchback",
  views: ["front34"],
  images: null,
});

Deno.test("glb: structure, compression, external files, triangles", () => {
  expect(inspectGlb(makeGlb())).toEqual({ ok: true, triangles: 12 });
  expect(inspectGlb(makeGlb({ extensions: ["KHR_draco_mesh_compression"] })))
    .toEqual({ ok: false, reason: "compressed" });
  expect(inspectGlb(makeGlb({ extensions: ["KHR_texture_basisu"] })).ok)
    .toBe(false);
  expect(inspectGlb(makeGlb({ uri: "https://evil.example/x.bin" })))
    .toEqual({ ok: false, reason: "external_uri" });
  expect(
    inspectGlb(makeGlb({ uri: "data:application/octet-stream;base64,AA==" }))
      .ok,
  )
    .toBe(true);
  expect(inspectGlb(makeGlb({ triangles: 400_001 })))
    .toEqual({ ok: false, reason: "too_many_triangles" });
  const Broken = makeGlb();
  Broken[4] = 1;
  expect(inspectGlb(Broken)).toEqual({ ok: false, reason: "not_glb_2" });
  expect(inspectGlb(makeGlb().subarray(0, 40)).ok).toBe(false);
});

Deno.test("matching: map first, then body and years", () => {
  const Gens = [
    generation("mk4", "MK4", 1997, 2006),
    generation("mk5", "MK5", 2003, 2009),
    {
      ...generation("mk5-wagon", "MK5 Variant", 2003, 2009),
      body_type: "wagon",
    },
  ];
  const query = (extra: any) => ({
    make: "Volkswagen",
    model: "Golf",
    year: null,
    generationId: null,
    trim: null,
    bodyType: null,
    market: null,
    ...extra,
  });
  expect(chooseGeneration(Gens, query({ year: 1999 }), null)?.generation.slug)
    .toBe("mk4");
  expect(chooseGeneration(Gens, query({ year: 1999 }), null)?.exact).toBe(
    false,
  );
  expect(chooseGeneration(Gens, query({ year: 1999 }), "mk5")).toMatchObject({
    generation: { slug: "mk5" },
    exact: true,
  });
  expect(
    chooseGeneration(Gens, query({ year: 2005, bodyType: "Wagon" }), null)
      ?.generation.slug,
  ).toBe("mk5-wagon");
  // Nothing fits: the closest, with its real years.
  expect(chooseGeneration(Gens, query({ year: 2015 }), null)?.generation.slug)
    .toBe("mk5");
  expect(chooseGeneration([], query({}), null)).toBeNull();
});

Deno.test({
  name: "garage models against MongoDB",
  ignore: !hasMongod,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    const Mongo = await startMongo(undefined, "garage");
    Env.configuration = {
      ...Env.getAll(),
      DATABASE_CONNECTION_STRING: Mongo.url,
      JWT_SECRET: "garage-integration-secret-0123456789abcdef0123456789",
      CARIMAGES_ENABLED: "false",
      CARIMAGES_API_KEY: Key,
      CARIMAGES_API_SECRET: Secret,
      CARIMAGES_CACHE_UNTIL: "",
      PUBLIC_BASE_URL: "",
    };

    const Glb = makeGlb();
    const Files: Record<string, Uint8Array> = {
      "/files/golf-mk4.glb": Glb,
      "/files/polo.glb": makeGlb({
        extensions: ["KHR_draco_mesh_compression"],
      }),
      "/files/golf-mk3.glb": makeGlb({ padding: 1_200_000 }),
      "/files/bora.glb": makeGlb({ triangles: 20 }),
      "/files/vento.glb": makeGlb({ triangles: 30 }),
      "/files/corrado.glb": makeGlb({ triangles: 40 }),
    };
    /** The real 3D reply, as CarImagesAPI sent it on 2026-12-21. */
    const realReply = (slug: string, fallback: boolean) => ({
      vehicle: {
        make: { slug: "volkswagen", name: "Volkswagen" },
        model: { slug, name: slug },
        generation: {
          slug: "53i",
          name: null,
          year_start: 1988,
          year_end: 1995,
          body_type: null,
        },
      },
      model: {
        // The file link is the 3D route itself, on the API host.
        glb:
          `https://carimagesapi.com/api/v1/vehicles/volkswagen/${slug}/53i/model?redirect=1`,
        format: "glb",
        mime: "model/gltf-binary",
        watermarked: true,
        fallback,
      },
    });
    const Replies: Record<string, any> = {
      "golf/mk4-a4-1j": {
        model: {
          url:
            "https://cdn.carimagesapi.com/files/golf-mk4.glb?expires=1&sig=x",
        },
        watermarked: true,
        fallback: false,
      },
      "golf/mk5": { fallback: true, watermarked: true },
      "golf/mk3": {
        url: "https://cdn.carimagesapi.com/files/golf-mk3.glb",
        fallback: false,
      },
      "passat/b5": {
        url: "https://cdn.carimagesapi.com/files/a.glb",
        preview: "https://cdn.carimagesapi.com/files/b.webp",
        fallback: false,
        watermarked: true,
      },
      "polo/9n": {
        url: "https://cdn.carimagesapi.com/files/polo.glb",
        fallback: false,
      },
      // G9: everything inside `data`.
      "bora/1j": {
        data: {
          url: "https://cdn.carimagesapi.com/files/bora.glb",
          watermarked: true,
          fallback: false,
        },
      },
      "corrado/53i": realReply("corrado", false),
      "scirocco/53i": realReply("scirocco", true),
      "vento/1h": {
        url: "https://cdn.carimagesapi.com/files/vento.glb",
        watermarked: true,
        fallback: false,
      },
    };
    const Generations: Record<string, any[]> = {
      golf: [
        generation("mk3", "MK3", 1991, 1998),
        generation("mk4-a4-1j", "MK4/A4/1J", 1997, 2006),
        generation("mk5", "MK5", 2003, 2009),
      ],
      passat: [generation("b5", "B5", 1996, 2005)],
      polo: [generation("9n", "9N", 2001, 2009)],
      jetta: [generation("a5", "A5", 2005, 2010)],
      bora: [generation("1j", "1J", 1998, 2005)],
      vento: [generation("1h", "1H", 1992, 1998)],
      // As the real catalogue: no name, no body type.
      corrado: [{
        ...generation("53i", "", 1988, 1995),
        name: null,
        body_type: null,
      }],
      scirocco: [{
        ...generation("53i", "", 1988, 1995),
        name: null,
        body_type: null,
      }],
    };
    let Status: Record<string, number> = {};

    const Calls: URL[] = [];
    const RealFetch = globalThis.fetch;
    globalThis.fetch = ((input: any, init: any) => {
      const Url = new URL(String(input));
      if (!Url.hostname.endsWith("carimagesapi.com")) {
        return RealFetch(input, init);
      }
      Calls.push(Url);
      const json = (body: unknown, status = 200) =>
        Promise.resolve(new Response(JSON.stringify(body), { status }));
      const Path = Url.pathname;
      const Forced = Object.entries(Status).find(([part]) =>
        Path.includes(part)
      );
      if (Forced) {
        return Promise.resolve(
          new Response("{}", {
            status: Forced[1],
            headers: Forced[1] === 429 ? { "Retry-After": "120" } : {},
          }),
        );
      }
      const Sent = new Headers(init?.headers);
      if (Url.hostname === "cdn.carimagesapi.com") {
        // A signed CDN link: credentials must never reach it.
        if (Url.searchParams.has("api_key") || Sent.has("x-api-secret")) {
          return json({ error: "credentials sent to the CDN" }, 400);
        }
        const Bytes = Files[Path];
        return Promise.resolve(
          Bytes
            ? new Response(Bytes as Uint8Array<ArrayBuffer>)
            : new Response("", { status: 404 }),
        );
      }
      if (Path === "/api/v1/makes") {
        return json({
          data: [{ slug: "volkswagen", name: "Volkswagen" }],
          total: 1,
        });
      }
      if (Path === "/api/v1/makes/volkswagen/models") {
        return json({
          data: Object.keys(Generations).map((slug) => ({
            slug,
            name: slug[0].toUpperCase() + slug.slice(1),
          })),
        });
      }
      const Detail = /^\/api\/v1\/makes\/volkswagen\/models\/([a-z]+)$/.exec(
        Path,
      );
      if (Detail) {
        const Body = {
          slug: Detail[1],
          generations: Generations[Detail[1]] ?? [],
        };
        // G9: one model answers inside `data`.
        return json(Detail[1] === "bora" ? { data: Body } : Body);
      }
      const Model =
        /^\/api\/v1\/vehicles\/volkswagen\/([a-z]+\/[a-z0-9-]+)\/model$/
          .exec(Path);
      // As the real API: the file link wants the key and the secret, then
      // redirects to a signed CDN link.
      if (Model && Url.searchParams.get("redirect") === "1") {
        if (
          Url.searchParams.get("api_key") !== Key ||
          Sent.get("x-api-secret") !== Secret
        ) return json({ error: "unauthorized" }, 401);
        const Slug = Model[1].split("/")[0];
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: {
              Location:
                `https://cdn.carimagesapi.com/files/${Slug}.glb?expires=1&sig=x`,
            },
          }),
        );
      }
      if (Model && Replies[Model[1]]) return json(Replies[Model[1]]);
      return json({ error: "not found" }, 404);
    }) as typeof fetch;

    const Logs: string[] = [];
    const RealWarn = console.warn;
    const RealError = console.error;
    const RealInfo = console.info;
    console.warn = (...args: unknown[]) =>
      Logs.push(args.map(String).join(" "));
    console.info = (...args: unknown[]) =>
      Logs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) =>
      Logs.push(args.map(String).join(" "));

    await Loader.load({ excludeTypes: ["templates", "models"] });
    const Server = createAppServer();
    const { port } = await Server.start();
    const Host = `http://localhost:${port}`;

    const Tokens: Record<string, Record<string, string>> = {};
    const AccountIds: string[] = [];
    for (const Name of ["ali", "sara", "busy"]) {
      const Created = await createSignedIn(`${Name}.garage`);
      AccountIds.push(Created.id.toHexString());
      Tokens[Name] = { Authorization: `Bearer ${Created.token}` };
    }
    const call = async (
      who: string | null,
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      if (who !== "busy") {
        await RateCounterModel.collection.deleteMany({
          key: { $not: /^carimages:/ },
        } as any);
      }
      (Store as any).map?.clear?.();
      const Answer = await fetch(`${Host}/api${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(who ? Tokens[who] : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const Text = await Answer.text();
      let Json: any = null;
      try {
        Json = JSON.parse(Text);
      } catch {
        Json = null;
      }
      return {
        status: Answer.status,
        headers: Answer.headers,
        data: Json?.data,
        code: Json?.messages?.[0]?.code,
        field: Json?.messages?.[0]?.field,
      };
    };
    const models = (query: string, who = "ali", headers = {}) =>
      call(who, "GET", `/garage/models/?${query}`, undefined, headers);
    const enable = (values: Record<string, string> = {}) => {
      Env.configuration = {
        ...Env.getAll(),
        CARIMAGES_ENABLED: "true",
        ...values,
      };
    };
    const Golf = "make=Volkswagen&model=Golf&year=1999&bodyType=hatchback";
    /** The parsed log lines of one event, newest last. */
    const events = (name: string): any[] =>
      Logs.flatMap((line) => {
        try {
          const Parsed: any = JSON.parse(line);
          return Parsed?.event === name ? [Parsed] : [];
        } catch {
          return [];
        }
      });

    try {
      await t.step(
        "off by default; sign-in and a valid query required",
        async () => {
          const Off = await models(Golf);
          expect(Off.status).toBe(200);
          expect(Off.data).toEqual({ models: [] });
          expect(Calls.length).toBe(0);
          // G10: the reason is in the log.
          expect(events("garage.models.list").at(-1)).toEqual({
            event: "garage.models.list",
            make: "Volkswagen",
            model: "Golf",
            year: 1999,
            returned: 0,
            fromProvider: 0,
            ms: expect.any(Number),
            skipped: "disabled",
            cached: false,
          });
          expect((await call(null, "GET", `/garage/models/?${Golf}`)).status)
            .toBe(401);
          expect((await models("model=Golf")).field).toBe("make");
          expect((await models("make=VW&model=Golf&year=99")).field).toBe(
            "year",
          );
          expect((await models("make=VW&model=---")).field).toBe("model");
        },
      );

      let First: any;
      await t.step("on: one checked, stored, signed candidate", async () => {
        enable();
        const Answer = await models(Golf);
        expect(Answer.status).toBe(200);
        expect(Answer.data.models.length).toBe(1);
        First = Answer.data.models[0];
        expect(First).toMatchObject({
          id: "carimages-volkswagen-golf-mk4-a4-1j",
          format: "glb",
          sizeBytes: Glb.byteLength,
          sha256: await sha256Bytes(Glb),
          coverage: {
            kind: "vehicle",
            make: "Volkswagen",
            model: "Golf",
            yearFrom: 1997,
            yearTo: 2006,
            bodyType: "hatchback",
          },
          materialMapping: {},
          source: "CarImagesAPI",
          license: { redistributable: false },
          verification: "approved",
          publication: "published",
          provider: {
            id: "carimagesapi",
            generation: "MK4/A4/1J",
            watermarked: true,
            placeholder: false,
            generatedFromImage: true,
          },
        });
        expect(First.version).toMatch(/^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/);
        expect(First.coverage).not.toHaveProperty("generationId");
        expect(First.provider).not.toHaveProperty("cacheUntil");
        expect(new Date(First.provider.urlExpiresAt).getTime())
          .toBeGreaterThan(Date.now() + 400_000);
        expect(First.url.startsWith(`${Host}/api/garage/files/`)).toBe(true);
        expect(Answer.headers.get("cache-control")).toBe(
          "private, max-age=390",
        );

        // makes, models, generations, model, file.
        expect(Calls.map((url) => url.pathname)).toEqual([
          "/api/v1/makes",
          "/api/v1/makes/volkswagen/models",
          "/api/v1/makes/volkswagen/models/golf",
          "/api/v1/vehicles/volkswagen/golf/mk4-a4-1j/model",
          "/files/golf-mk4.glb",
        ]);
        for (const Url of Calls.slice(0, 4)) {
          expect(Url.searchParams.get("api_key")).toBe(Key);
        }
        expect(Calls[3].searchParams.get("api_secret")).toBe(Secret);
        expect(Calls[0].searchParams.has("api_secret")).toBe(false);
        const Usage: any[] = await ProviderUsageModel.collection.find({})
          .toArray();
        expect(
          Object.fromEntries(Usage.map((row) => [row.endpoint, row.requests])),
        ).toEqual({ makes: 1, models: 1, generations: 1, model: 1, file: 1 });
      });

      await t.step("the file, only through a valid link", async () => {
        const Answer = await fetch(First.url);
        const Bytes = new Uint8Array(await Answer.arrayBuffer());
        expect(Answer.status).toBe(200);
        expect(Bytes).toEqual(Glb);
        expect(events("garage.file").at(-1)).toEqual({
          event: "garage.file",
          modelId: "carimages-volkswagen-golf-mk4-a4-1j",
          status: 200,
          bytes: Glb.byteLength,
        });
        expect(Answer.headers.get("content-type")).toBe("model/gltf-binary");
        // Deno 2.6 (production) compresses the answer and drops the header;
        // when it is there, it must be right. The bytes are checked above.
        const Length = Answer.headers.get("content-length");
        if (Length !== null) expect(Length).toBe(String(Glb.byteLength));
        expect(Answer.headers.get("x-content-type-options")).toBe("nosniff");

        const Tampered = First.url.replace(/sig=[0-9a-f]/, "sig=z");
        expect(
          await fetch(Tampered).then(async (r) => {
            await r.body?.cancel();
            return r.status;
          }),
        ).toBe(403);
        expect(events("garage.file").at(-1)).toMatchObject({ status: 403 });
        const Url = new URL(First.url);
        const Parts = Url.pathname.split("/");
        expect(
          await verifyFileSignature(
            Parts.at(-2)!,
            Parts.at(-1)!.replace(".glb", ""),
            String(Math.floor(Date.now() / 1000) - 1),
            Url.searchParams.get("sig")!,
          ),
        ).toBe(false);
        const Missing = First.url.replace(
          /\/[^/]+\.glb/,
          "/2000-01-01-00000000.glb",
        );
        expect(
          await fetch(Missing).then(async (r) => {
            await r.body?.cancel();
            return r.status;
          }),
        ).toBe(403);
      });

      await t.step("cached: no provider call, same ETag, 304", async () => {
        const Before = Calls.length;
        const Again = await models(Golf);
        expect(Calls.length).toBe(Before);
        expect(Again.data.models[0].url).toBe(First.url);
        const Tag = Again.headers.get("etag")!;
        const Unchanged = await models(Golf, "ali", { "If-None-Match": Tag });
        expect(Unchanged.status).toBe(304);

        // Weak comparison: strong or weak, in a list, or `*`.
        const Opaque = Tag.replace(/^W\//, "");
        for (
          const Header of [Opaque, `W/${Opaque}`, `"other", ${Tag}`, "*"]
        ) {
          expect([
            Header,
            (await models(Golf, "ali", {
              "If-None-Match": Header,
            })).status,
          ]).toEqual([Header, 304]);
        }
        expect(
          (await models(Golf, "ali", { "If-None-Match": '"other"' })).status,
        ).toBe(200);
      });

      await t.step("the reviewed map gives our generation id", async () => {
        await ProviderModelMapModel.collection.insertOne({
          provider: "carimagesapi",
          ourMakeKey: "volkswagen",
          ourModelKey: "golfiv",
          ourGenerationId: "volkswagen/golf/mk4",
          providerMake: "volkswagen",
          providerModel: "golf",
          providerGeneration: "mk4-a4-1j",
          reviewedBy: "owner",
          reviewedAt: new Date(),
        } as any);
        const Before = Calls.length;
        const Mapped = await models(
          "make=Volkswagen&model=Golf%20IV&year=2001&generationId=volkswagen%2Fgolf%2Fmk4",
        );
        expect(Mapped.data.models[0].coverage.generationId)
          .toBe("volkswagen/golf/mk4");
        // Everything came from the caches and the stored file.
        expect(Calls.length).toBe(Before);
      });

      await t.step(
        "fallbacks and unclear replies are never returned",
        async () => {
          const none = async (query: string) =>
            (await models(`make=Volkswagen&${query}`)).data.models;
          // The closest generation is a placeholder.
          expect(await none("model=Golf&year=2008")).toEqual([]);
          // G10: the reply's field names and flags, never its links.
          expect(events("carimages.no_model").at(-1)).toEqual({
            event: "carimages.no_model",
            reason: "fallback",
            status: 200,
            fields: ["fallback", "watermarked"],
            dataFields: null,
            modelFields: null,
            vehicleFields: null,
            fallback: true,
            watermarked: true,
            links: 0,
          });
          const Before = Calls.length;
          expect(await none("model=Golf&year=2008")).toEqual([]);
          expect(Calls.length).toBe(Before);
          // Two links in the reply: which one is the model is unclear.
          expect(await none("model=Passat&year=2000")).toEqual([]);
          // Draco is refused, and nothing is stored for it.
          expect(await none("model=Polo&year=2005")).toEqual([]);
          expect(await GarageModelModel.collection.countDocuments({})).toBe(1);
          // Unknown make or model: no candidate, not an error.
          expect(await none("model=Unknown")).toEqual([]);
          expect((await models("make=Lada&model=Niva")).data.models).toEqual(
            [],
          );
        },
      );

      await t.step(
        "G9 and G8: a reply inside data; our catalogue's names",
        async () => {
          const Answer = await models("make=volkswagen&model=BORA&year=2000");
          expect(Answer.data.models.length).toBe(1);
          expect(Answer.data.models[0]).toMatchObject({
            id: "carimages-volkswagen-bora-1j",
            sha256: await sha256Bytes(Files["/files/bora.glb"]),
            coverage: { kind: "vehicle", make: "volkswagen", model: "BORA" },
            provider: { watermarked: true, placeholder: false },
          });
          expect(events("garage.models.list").at(-1)).toMatchObject({
            make: "volkswagen",
            model: "BORA",
            year: 2000,
            returned: 1,
            fromProvider: 1,
            skipped: null,
            cached: false,
          });
          expect(events("garage.models.provider").map((line) => line.step))
            .toEqual(expect.arrayContaining(["generations", "model", "file"]));
        },
      );

      await t.step("G9b: the real reply, flags inside model", async () => {
        const Answer = await models(
          "make=Volkswagen&model=Corrado&year=1990&bodyType=coupe",
        );
        expect(Answer.data.models.length).toBe(1);
        expect(Answer.data.models[0]).toMatchObject({
          id: "carimages-volkswagen-corrado-53i",
          sizeBytes: Files["/files/corrado.glb"].byteLength,
          sha256: await sha256Bytes(Files["/files/corrado.glb"]),
          coverage: {
            make: "Volkswagen",
            model: "Corrado",
            yearFrom: 1988,
            yearTo: 1995,
            bodyType: null,
          },
          provider: {
            generation: "53i",
            watermarked: true,
            placeholder: false,
          },
        });
        // The link hop carried the key and the secret; the CDN hop neither.
        const Hops = Calls.filter((url) =>
          url.pathname.includes("corrado") &&
          (url.searchParams.get("redirect") === "1" ||
            url.hostname === "cdn.carimagesapi.com")
        );
        expect(
          Hops.map((url) => [url.hostname, url.searchParams.has("api_key")]),
        )
          .toEqual([["carimagesapi.com", true], [
            "cdn.carimagesapi.com",
            false,
          ]]);
        expect(
          events("garage.models.provider")
            .filter((line) => line.step.startsWith("file"))
            .slice(-2)
            .map((line) => [line.step, line.status]),
        ).toEqual([["file_link", 302], ["file", 200]]);
        expect(
          await ProviderUsageModel.collection.countDocuments({
            endpoint: "file_link",
          }),
        ).toBe(1);
        // A placeholder in the same shape is still refused.
        expect(
          (await models("make=Volkswagen&model=Scirocco&year=1990")).data
            .models,
        ).toEqual([]);
        expect(events("carimages.no_model").at(-1)).toMatchObject({
          reason: "fallback",
          fields: ["vehicle", "model"],
          modelFields: ["glb", "format", "mime", "watermarked", "fallback"],
          fallback: true,
          links: 1,
        });
      });

      await t.step("G11: a provider error is not kept as none", async () => {
        const Vento = "make=Volkswagen&model=Vento&year=1995";
        Status = { "/vehicles/volkswagen/vento": 500 };
        expect((await models(Vento)).data.models).toEqual([]);
        expect(events("garage.models.list").at(-1)).toMatchObject({
          returned: 0,
          skipped: "provider_unavailable",
        });
        Status = {};
        // Asked again at once, not 24 hours later.
        const Again = await models(Vento);
        expect(Again.data.models.length).toBe(1);
        expect(Again.data.models[0].id).toBe("carimages-volkswagen-vento-1h");
        // And then answered from the cache.
        const Before = Calls.length;
        expect((await models(Vento)).data.models.length).toBe(1);
        expect(Calls.length).toBe(Before);
        expect(events("garage.models.list").at(-1)).toMatchObject({
          cached: true,
        });
      });

      await t.step("storage limit", async () => {
        enable({ CARIMAGES_STORAGE_LIMIT_MB: "1" });
        expect(
          (await models("make=Volkswagen&model=Golf&year=1992")).data.models,
        )
          .toEqual([]);
        expect(Logs.join("\n")).toContain("carimages.storage_full");
        enable({ CARIMAGES_STORAGE_LIMIT_MB: "200" });
      });

      await t.step("provider refusals: pause, alert, budget", async () => {
        Status = { "/models/jetta": 429 };
        expect((await models("make=Volkswagen&model=Jetta&year=2007")).status)
          .toBe(200);
        Status = {};
        const Paused = Calls.length;
        // Paused for 120 s: even a new question calls nobody.
        expect(
          (await models("make=Volkswagen&model=Jetta&year=2006")).data.models,
        )
          .toEqual([]);
        expect(Calls.length).toBe(Paused);
        await ProviderLookupModel.collection.deleteOne({ queryHash: "pause" });

        Status = { "/models/jetta": 401 };
        await models("make=Volkswagen&model=Jetta&year=2008");
        Status = {};
        expect(Logs.join("\n")).toContain(
          '"event":"carimages.auth_failed","status":401',
        );

        enable({ CARIMAGES_MONTHLY_BUDGET: "0" });
        const Spent = Calls.length;
        await models("make=Volkswagen&model=Jetta&year=2009");
        expect(Calls.length).toBe(Spent);
        enable({ CARIMAGES_MONTHLY_BUDGET: "4500" });
      });

      await t.step("30 lists an hour per user", async () => {
        let Last: any = null;
        for (let index = 0; index < 31; index++) {
          Last = await models(Golf, "busy");
        }
        expect(Last.status).toBe(429);
        expect(Last.code).toBe("RATE_LIMITED");
        expect(Number(Last.headers.get("retry-after"))).toBeGreaterThan(0);
      });

      await t.step("missing models are counted, not who asked", async () => {
        const Body = { make: "Lada", model: "Niva", year: "1990" };
        const Key1 = { "Idempotency-Key": "niva-1" };
        const One = await call(
          "ali",
          "POST",
          "/garage/model-requests/",
          Body,
          Key1,
        );
        expect(One.status).toBe(202);
        expect(One.data.state).toBe("received");
        const Replay = await call(
          "ali",
          "POST",
          "/garage/model-requests/",
          Body,
          Key1,
        );
        expect(Replay.data.requestId).toBe(One.data.requestId);
        const Other = await call("sara", "POST", "/garage/model-requests/", {
          ...Body,
          make: " lada ",
        });
        expect(Other.data.requestId).toBe(One.data.requestId);
        const Stored: any = await GarageModelRequestModel.collection.findOne(
          {},
        );
        expect(Stored.count).toBe(2);
        for (const Who of ["ali.garage", "sara.garage", ...AccountIds]) {
          expect(JSON.stringify(Stored)).not.toContain(Who);
        }
        expect(
          (await call("ali", "POST", "/garage/model-requests/", {
            make: "Lada",
          }))
            .field,
        ).toBe("model");
      });

      await t.step(
        "subscription end: phones and server delete copies",
        async () => {
          enable({ CARIMAGES_CACHE_UNTIL: "2099-01-01T00:00:00Z" });
          expect((await models(Golf)).data.models[0].provider.cacheUntil)
            .toBe("2099-01-01T00:00:00.000Z");
          enable({ CARIMAGES_CACHE_UNTIL: "2020-01-01T00:00:00Z" });
          expect((await models(Golf)).data.models).toEqual([]);
          expect(await GarageModelModel.collection.countDocuments({})).toBe(0);
          expect(await GarageModelChunkModel.collection.countDocuments({}))
            .toBe(0);
          expect(
            await fetch(First.url).then(async (r) => {
              await r.body?.cancel();
              return r.status;
            }),
          ).toBe(410);
        },
      );

      await t.step("no key or secret in logs or storage", async () => {
        const Stored = JSON.stringify([
          await ProviderLookupModel.collection.find({}).toArray(),
          await ProviderUsageModel.collection.find({}).toArray(),
          await GarageModelRequestModel.collection.find({}).toArray(),
        ]);
        for (const Text of [Logs.join("\n"), Stored]) {
          expect(Text).not.toContain(Key);
          expect(Text).not.toContain(Secret);
        }
        // G10: no token, signature, link or user in the log either.
        const Logged = Logs.join("\n");
        for (const Header of Object.values(Tokens)) {
          expect(Logged).not.toContain(Header.Authorization.slice(7));
        }
        expect(Logged).not.toContain("sig=");
        expect(Logged).not.toContain("cdn.carimagesapi.com");
        for (const Id of AccountIds) expect(Logged).not.toContain(Id);
      });
    } finally {
      console.warn = RealWarn;
      console.error = RealError;
      console.info = RealInfo;
      globalThis.fetch = RealFetch;
      await Server.end();
      await Mongo.stop();
    }
  },
});

// deno-lint-ignore-file no-explicit-any
/**
 * Structure check of a binary glTF file before it is stored
 * (CARIMAGES_API_BACKEND_REQUIREMENTS.md §6 step 6, §14; garage §12).
 *
 * Read-only and bounded: the JSON chunk is parsed, nothing is executed and
 * no external file is fetched. Rules: GLB 2.0, at most 24 MB, no external
 * URIs, no Draco or KTX2, at most 400,000 triangles.
 */
export const MaxGlbBytes = 24 * 1024 * 1024;
export const MaxTriangles = 400_000;

const Refused = new Set([
  "KHR_draco_mesh_compression",
  "KHR_texture_basisu",
]);

const Magic = 0x46546c67; // "glTF"
const JsonChunk = 0x4e4f534a; // "JSON"
const BinChunk = 0x004e4942; // "BIN\0"

export type GlbCheck =
  | { ok: true; triangles: number }
  | { ok: false; reason: string };

const fail = (reason: string): GlbCheck => ({ ok: false, reason });

/** Embedded data is fine; anything that points elsewhere is not. */
const external = (uri: unknown) =>
  typeof uri === "string" && !uri.startsWith("data:");

const trianglesOf = (gltf: any) => {
  const Accessors: any[] = Array.isArray(gltf.accessors) ? gltf.accessors : [];
  const Meshes: any[] = Array.isArray(gltf.meshes) ? gltf.meshes : [];
  const Uses = new Map<number, number>();
  for (const Node of Array.isArray(gltf.nodes) ? gltf.nodes : []) {
    if (Number.isInteger(Node?.mesh)) {
      Uses.set(Node.mesh, (Uses.get(Node.mesh) ?? 0) + 1);
    }
  }

  let Total = 0;
  Meshes.forEach((mesh, index) => {
    let PerMesh = 0;
    for (
      const Primitive of Array.isArray(mesh?.primitives) ? mesh.primitives : []
    ) {
      const Mode = Primitive?.mode ?? 4;
      const Source = Number.isInteger(Primitive?.indices)
        ? Accessors[Primitive.indices]
        : Accessors[Primitive?.attributes?.POSITION];
      const Count = Number(Source?.count) || 0;
      if (Mode === 4) PerMesh += Math.floor(Count / 3);
      else if (Mode === 5 || Mode === 6) PerMesh += Math.max(0, Count - 2);
    }
    Total += PerMesh * Math.max(1, Uses.get(index) ?? 0);
  });
  return Total;
};

export const inspectGlb = (bytes: Uint8Array): GlbCheck => {
  if (bytes.byteLength < 20) return fail("too_small");
  if (bytes.byteLength > MaxGlbBytes) return fail("too_large");

  const View = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (View.getUint32(0, true) !== Magic) return fail("not_glb");
  if (View.getUint32(4, true) !== 2) return fail("not_glb_2");
  if (View.getUint32(8, true) !== bytes.byteLength) return fail("length");

  const JsonLength = View.getUint32(12, true);
  if (View.getUint32(16, true) !== JsonChunk) return fail("no_json");
  if (20 + JsonLength > bytes.byteLength) return fail("length");

  let Offset = 20 + JsonLength;
  while (Offset < bytes.byteLength) {
    if (Offset + 8 > bytes.byteLength) return fail("length");
    const Length = View.getUint32(Offset, true);
    const Type = View.getUint32(Offset + 4, true);
    if (Type !== BinChunk && Offset === 20 + JsonLength) {
      return fail("chunk");
    }
    Offset += 8 + Length;
    if (Offset > bytes.byteLength) return fail("length");
  }

  let Gltf: any;
  try {
    Gltf = JSON.parse(
      new TextDecoder().decode(bytes.subarray(20, 20 + JsonLength)),
    );
  } catch {
    return fail("json");
  }
  if (!Gltf || typeof Gltf !== "object") return fail("json");
  if (String(Gltf.asset?.version ?? "") !== "2.0") return fail("not_glb_2");

  const Extensions = [
    ...(Array.isArray(Gltf.extensionsUsed) ? Gltf.extensionsUsed : []),
    ...(Array.isArray(Gltf.extensionsRequired) ? Gltf.extensionsRequired : []),
  ];
  if (Extensions.some((name) => Refused.has(name))) return fail("compressed");

  const Items = [
    ...(Array.isArray(Gltf.buffers) ? Gltf.buffers : []),
    ...(Array.isArray(Gltf.images) ? Gltf.images : []),
  ];
  if (Items.some((item) => external(item?.uri))) return fail("external_uri");

  const Triangles = trianglesOf(Gltf);
  if (Triangles > MaxTriangles) return fail("too_many_triangles");
  return { ok: true, triangles: Triangles };
};

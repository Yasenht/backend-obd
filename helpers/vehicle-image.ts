// deno-lint-ignore-file no-explicit-any
/**
 * Custom vehicle images (VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md §6,
 * VM10–VM12). Nothing here trusts the client:
 *  - the body is read with a hard byte limit;
 *  - JPEG is recognised by magic bytes, then its marker structure is
 *    walked completely (frame header, tables, entropy-coded scans, EOI);
 *  - EXIF/XMP/ICC/comment segments and trailing bytes are removed without
 *    re-encoding, so a clean upload is stored byte-for-byte;
 *  - downloads use HMAC-signed URLs that expire after 15 minutes and name
 *    one stored object.
 *
 * Limitation: no pixel decoder is bundled. The structural walk rejects
 * truncated, malformed and oversized images and unsupported codings, but
 * corrupt Huffman data inside a well-formed scan is not detected.
 */
import { Env } from "@Core/common/env.ts";
import { reject } from "@Helpers/health-api.ts";

export const MaxImageBytes = 2 * 1024 * 1024;
/** Multipart boundaries and the `sha256` field. */
const MultipartOverheadBytes = 64 * 1024;
/**
 * §6 says "320–4096 px per side", but the app produces 16:9 images and
 * accepts inputs down to 320 × 180, so the minimum height is 180.
 */
export const MinImageWidth = 320;
export const MinImageHeight = 180;
export const MaxImageSide = 4096;
export const MaxImagePixels = 16_000_000;
export const SignedUrlTtlSeconds = 15 * 60;

/* -------------------------------------------------------------------------- */
/* Request body                                                               */
/* -------------------------------------------------------------------------- */

const tooLarge = (): never =>
  reject(
    413,
    "IMAGE_TOO_LARGE",
    "لا يمكن أن يتجاوز حجم الصورة 2 ميغابايت.",
    "image",
  );

/** Read the raw body, stopping as soon as the limit is exceeded. */
export const readLimitedBody = async (
  ctx: any,
  maxBytes = MaxImageBytes + MultipartOverheadBytes,
): Promise<Uint8Array> => {
  const Request = ctx.router.request;
  const Declared = Number(Request.headers.get("content-length") ?? "");

  if (Number.isFinite(Declared) && Declared > maxBytes) tooLarge();
  if (!Request.hasBody) return new Uint8Array();

  const Stream: ReadableStream<Uint8Array> | null = Request.body.stream;
  if (!Stream) return new Uint8Array(await Request.body.arrayBuffer());

  const Chunks: Uint8Array[] = [];
  let Total = 0;
  const Reader = Stream.getReader();

  while (true) {
    const { done, value } = await Reader.read();
    if (done) break;
    Total += value.byteLength;
    if (Total > maxBytes) {
      await Reader.cancel().catch(() => {});
      tooLarge();
    }
    Chunks.push(value);
  }

  const Out = new Uint8Array(Total);
  let Offset = 0;
  for (const Chunk of Chunks) {
    Out.set(Chunk, Offset);
    Offset += Chunk.byteLength;
  }
  return Out;
};

export interface ImageUpload {
  bytes: Uint8Array;
  sha256: string;
}

/** Parse `multipart/form-data` with an `image` file and a `sha256` field. */
export const parseImageMultipart = async (
  body: Uint8Array,
  contentType: string,
): Promise<{ image: Uint8Array | null; sha256: string | null }> => {
  let Form: FormData;

  try {
    Form = await new Request("http://upload.local/", {
      method: "POST",
      headers: { "content-type": contentType },
      body: body as unknown as BodyInit,
    }).formData();
  } catch {
    return reject(
      400,
      "VALIDATION",
      "The multipart body could not be parsed.",
      "image",
    );
  }

  const Image = Form.get("image");
  const Sha = Form.get("sha256");

  return {
    image: Image instanceof Blob
      ? new Uint8Array(await Image.arrayBuffer())
      : null,
    sha256: typeof Sha === "string" ? Sha.trim() : null,
  };
};

/* -------------------------------------------------------------------------- */
/* JPEG inspection                                                            */
/* -------------------------------------------------------------------------- */

export const hasJpegMagic = (bytes: Uint8Array) =>
  bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 &&
  bytes[2] === 0xFF;

export type JpegInspection =
  | { ok: true; width: number; height: number; stripped: Uint8Array }
  | {
    ok: false;
    code: "IMAGE_DECODE_FAILED" | "IMAGE_DIMENSIONS";
    reason: string;
  };

/** Baseline, extended sequential and progressive Huffman coding. */
const SupportedFrames = new Set([0xC0, 0xC1, 0xC2]);
/** Any other SOFn (lossless, hierarchical, arithmetic) is rejected. */
const OtherFrames = new Set([
  0xC3,
  0xC5,
  0xC6,
  0xC7,
  0xC9,
  0xCA,
  0xCB,
  0xCD,
  0xCE,
  0xCF,
]);

/**
 * Segments that never affect decoding and may carry personal data:
 * APP1 (EXIF/XMP), APP2 (ICC/FlashPix), APP3–APP13, APP15 and comments.
 * APP0 (JFIF) and APP14 (Adobe colour transform) are kept.
 */
const isMetadataMarker = (marker: number) =>
  marker === 0xFE ||
  (marker >= 0xE1 && marker <= 0xEF && marker !== 0xEE);

/**
 * Walk every marker segment of a JPEG. Returns its dimensions and the bytes
 * to store (metadata segments and anything after EOI removed).
 */
export const inspectJpeg = (bytes: Uint8Array): JpegInspection => {
  const failed = (reason: string): JpegInspection => ({
    ok: false,
    code: "IMAGE_DECODE_FAILED",
    reason,
  });

  if (!hasJpegMagic(bytes)) return failed("missing SOI marker");

  const Kept: Uint8Array[] = [bytes.subarray(0, 2)];
  let Position = 2;
  let Width = 0;
  let Height = 0;
  let Components = 0;
  let HasQuant = false;
  let HasHuffman = false;
  let Scans = 0;
  let Ended = false;

  const u16 = (at: number) => (bytes[at] << 8) | bytes[at + 1];

  while (Position < bytes.length) {
    if (bytes[Position] !== 0xFF) return failed("expected a marker");

    // Fill bytes (0xFF padding) before a marker are allowed.
    let MarkerAt = Position;
    while (MarkerAt + 1 < bytes.length && bytes[MarkerAt + 1] === 0xFF) {
      MarkerAt++;
    }
    if (MarkerAt + 1 >= bytes.length) return failed("truncated marker");

    const Marker = bytes[MarkerAt + 1];
    const SegmentStart = MarkerAt;

    if (Marker === 0xD9) {
      if (!Scans) return failed("no image data before EOI");
      Kept.push(bytes.subarray(SegmentStart, SegmentStart + 2));
      Ended = true;
      break;
    }

    if (Marker === 0xD8 || Marker === 0x00) return failed("unexpected marker");

    if (Marker === 0x01 || (Marker >= 0xD0 && Marker <= 0xD7)) {
      // Stand-alone markers without a length.
      Kept.push(bytes.subarray(SegmentStart, SegmentStart + 2));
      Position = SegmentStart + 2;
      continue;
    }

    if (SegmentStart + 4 > bytes.length) return failed("truncated segment");
    const Length = u16(SegmentStart + 2);
    const SegmentEnd = SegmentStart + 2 + Length;
    if (Length < 2 || SegmentEnd > bytes.length) {
      return failed("segment length out of bounds");
    }

    const Data = SegmentStart + 4;

    if (OtherFrames.has(Marker)) return failed("unsupported JPEG coding");

    if (SupportedFrames.has(Marker)) {
      if (Width) return failed("more than one frame header");
      if (Length < 8) return failed("short frame header");
      if (bytes[Data] !== 8) return failed("unsupported sample precision");

      Height = u16(Data + 1);
      Width = u16(Data + 3);
      Components = bytes[Data + 5];

      if (Components !== 1 && Components !== 3) {
        return failed("unsupported number of colour components");
      }
      if (Length !== 8 + 3 * Components) {
        return failed("bad frame header length");
      }
      if (!Width || !Height) return failed("missing dimensions");

      for (let index = 0; index < Components; index++) {
        const Sampling = bytes[Data + 7 + index * 3];
        const Horizontal = Sampling >> 4;
        const Vertical = Sampling & 0x0F;
        const Table = bytes[Data + 8 + index * 3];
        if (
          Horizontal < 1 || Horizontal > 4 || Vertical < 1 || Vertical > 4 ||
          Table > 3
        ) {
          return failed("invalid component specification");
        }
      }
    } else if (Marker === 0xDB) {
      HasQuant = true;
    } else if (Marker === 0xC4) {
      HasHuffman = true;
    } else if (Marker === 0xDA) {
      if (!Width) return failed("scan before frame header");
      if (!HasQuant || !HasHuffman) return failed("missing tables");

      const Selectors = bytes[Data];
      if (
        Selectors < 1 || Selectors > Components ||
        Length !== 6 + 2 * Selectors
      ) {
        return failed("invalid scan header");
      }

      // Entropy-coded data runs to the next marker that is neither a stuffed
      // byte (FF00) nor a restart marker (FFD0–FFD7).
      let Cursor = SegmentEnd;
      while (Cursor + 1 < bytes.length) {
        if (bytes[Cursor] === 0xFF) {
          const Next = bytes[Cursor + 1];
          if (Next !== 0x00 && !(Next >= 0xD0 && Next <= 0xD7)) {
            if (Next === 0xFF) {
              Cursor++;
              continue;
            }
            break;
          }
          Cursor += 2;
          continue;
        }
        Cursor++;
      }

      if (Cursor + 1 >= bytes.length) return failed("truncated scan data");
      if (Cursor === SegmentEnd) return failed("empty scan");

      Kept.push(bytes.subarray(SegmentStart, Cursor));
      Scans++;
      Position = Cursor;
      continue;
    }

    if (!isMetadataMarker(Marker)) {
      Kept.push(bytes.subarray(SegmentStart, SegmentEnd));
    }

    Position = SegmentEnd;
  }

  if (!Ended) return failed("missing EOI marker");

  if (Width * Height > MaxImagePixels) {
    return failed("image exceeds 16 megapixels");
  }

  if (
    Width < MinImageWidth || Height < MinImageHeight ||
    Width > MaxImageSide || Height > MaxImageSide
  ) {
    return {
      ok: false,
      code: "IMAGE_DIMENSIONS",
      reason: `dimensions ${Width}×${Height} are outside the allowed range`,
    };
  }

  const Size = Kept.reduce((total, part) => total + part.byteLength, 0);
  const Stripped = new Uint8Array(Size);
  let Offset = 0;
  for (const Part of Kept) {
    Stripped.set(Part, Offset);
    Offset += Part.byteLength;
  }

  return { ok: true, width: Width, height: Height, stripped: Stripped };
};

/* -------------------------------------------------------------------------- */
/* Signed download URLs                                                       */
/* -------------------------------------------------------------------------- */

let FallbackSecret: string | null = null;

/**
 * Signing key: `IMAGE_URL_SECRET`, else `ENCRYPTION_KEY`, else `JWT_SECRET`.
 * Without any, a per-process random key is used (URLs then stop working
 * after a restart, which only means the app fetches a new one).
 */
const signingSecret = () => {
  const All = Env.getAll() as Record<string, string | undefined>;
  return All.IMAGE_URL_SECRET || All.ENCRYPTION_KEY || All.JWT_SECRET ||
    (FallbackSecret ??= crypto.randomUUID() + crypto.randomUUID());
};

const hmacHex = async (message: string) => {
  const Key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`vehicle-image:${signingSecret()}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const Signature = await crypto.subtle.sign(
    "HMAC",
    Key,
    new TextEncoder().encode(message),
  );
  return Array.from(new Uint8Array(Signature))
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

const signedMessage = (vehicleKey: string, imageId: string, expires: number) =>
  `${vehicleKey}|${imageId}|${expires}`;

/** Constant-time string comparison. */
const safeEqual = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let Diff = 0;
  for (let index = 0; index < a.length; index++) {
    Diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return Diff === 0;
};

/**
 * HTTPS base URL of this API. `PUBLIC_BASE_URL` wins; behind a TLS-ending
 * proxy the request origin is upgraded when `X-Forwarded-Proto: https`.
 */
export const imageBaseUrl = (ctx: any) => {
  const Configured = Deno.env.get("PUBLIC_BASE_URL");
  if (Configured) return Configured.replace(/\/$/, "");

  const Url = new URL(ctx.router.request.url);
  const Forwarded = ctx.router.request.headers.get("x-forwarded-proto");
  if (Forwarded?.split(",")[0].trim().toLowerCase() === "https") {
    Url.protocol = "https:";
  }
  return `${Url.origin}/api`;
};

export const signImageUrl = async (
  ctx: any,
  vehicleKey: string,
  imageId: string,
  now = Date.now(),
) => {
  const Expires = Math.floor(now / 1000) + SignedUrlTtlSeconds;
  const Signature = await hmacHex(signedMessage(vehicleKey, imageId, Expires));
  const Query = new URLSearchParams({
    id: imageId,
    expires: String(Expires),
    signature: Signature,
  });

  return {
    url: `${imageBaseUrl(ctx)}/health/vehicles/${
      encodeURIComponent(vehicleKey)
    }/image/content?${Query}`,
    expiresAt: new Date(Expires * 1000),
  };
};

export const verifyImageSignature = async (
  vehicleKey: string,
  imageId: string,
  expires: string,
  signature: string,
) => {
  const Expires = Number(expires);
  if (!Number.isInteger(Expires) || Expires * 1000 < Date.now()) return false;
  // A URL never lives longer than the TTL, whatever `expires` says.
  if (Expires * 1000 > Date.now() + SignedUrlTtlSeconds * 1000 + 60_000) {
    return false;
  }
  return safeEqual(
    await hmacHex(signedMessage(vehicleKey, imageId, Expires)),
    signature.toLowerCase(),
  );
};

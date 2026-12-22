/**
 * Read a request body with a hard byte limit. Every route must read its body
 * through this function: `request.body.json()` and similar load the whole
 * body into memory before any size check.
 */

/** The parts of an oak `Request` used here. */
export interface BodyRequest {
  headers: Headers;
  hasBody: boolean;
  body: { stream: ReadableStream<Uint8Array> | null };
}

/**
 * The body bytes, or `null` when it is larger than `maxBytes`. A larger
 * declared `content-length` is refused without reading; without one, reading
 * stops at the first chunk past the limit.
 */
export const readBodyBytes = async (
  request: BodyRequest,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> => {
  const Declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(Declared) && Declared > maxBytes) return null;

  const Stream = request.hasBody ? request.body.stream : null;
  if (!Stream) return new Uint8Array();

  const Chunks: Uint8Array[] = [];
  let Total = 0;
  const Reader = Stream.getReader();

  while (true) {
    const { done, value } = await Reader.read();
    if (done) break;
    Total += value.byteLength;
    if (Total > maxBytes) {
      await Reader.cancel().catch(() => {});
      return null;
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

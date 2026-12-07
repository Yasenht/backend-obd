/**
 * Minimal, structurally valid JPEG files for the vehicle image tests
 * (VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md §6). The scan data is not a
 * decodable picture; it only exercises the marker walk.
 */
const segment = (marker: number, payload: number[]) => [
  0xFF,
  marker,
  ((payload.length + 2) >> 8) & 0xFF,
  (payload.length + 2) & 0xFF,
  ...payload,
];

export const syntheticJpeg = (
  options: {
    width?: number;
    height?: number;
    frame?: number;
    metadata?: boolean;
    trailing?: number[];
    eoi?: boolean;
  } = {},
) => {
  const { width = 640, height = 360, frame = 0xC0 } = options;
  return new Uint8Array([
    0xFF,
    0xD8,
    ...segment(0xE0, [0x4A, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...(options.metadata
      ? [
        ...segment(0xE1, [0x45, 0x78, 0x69, 0x66, 0, 0, 0x47, 0x50, 0x53]),
        ...segment(0xFE, [0x63, 0x6F, 0x6D]),
      ]
      : []),
    ...segment(0xDB, [0, ...Array(64).fill(1)]),
    ...segment(frame, [
      8,
      height >> 8,
      height & 0xFF,
      width >> 8,
      width & 0xFF,
      3,
      1,
      0x22,
      0,
      2,
      0x11,
      1,
      3,
      0x11,
      1,
    ]),
    ...segment(0xC4, [0, ...Array(16).fill(0)]),
    ...segment(0xDA, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]),
    0x12,
    0x34,
    0xFF,
    0x00,
    0x56,
    0xFF,
    0xD0,
    0x78,
    ...(options.eoi === false ? [] : [0xFF, 0xD9]),
    ...(options.trailing ?? []),
  ]);
};

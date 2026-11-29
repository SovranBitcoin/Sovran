/**
 * Junk QR frames for the loading placeholder — never real data.
 *
 * One junk payload of the expected length is encoded for its module count and
 * fixed patterns; each frame fills the rest with its own noise, so cycling
 * them reads as a live, shimmering code of the density the real request will
 * have. Nobody scans one, so no mask is chosen for it (most of the cost of
 * encoding) and only the first is encoded at all. Frames
 * are generated once per (length, size) and cached for the session: the
 * placeholder must not re-encode on the JS thread while it plays, because it
 * plays precisely while the JS thread is busy building the real payload.
 */

import { create as createQrCode } from 'qrcode';

export const QR_PLACEHOLDER_FRAME_COUNT = 6;
/** The live QR's error-correction level (`QrMatrix`), so the junk lands in
 * the same QR version as the live code encoded from a payload of equal length. */
const QR_ECL = 'M';
/** Byte mode caps out at ~2.3k chars for version 40 at ECL M; the live QR
 * splits anything longer into UR fragments anyway. */
const MAX_PLACEHOLDER_LENGTH = 2000;
const MIN_PLACEHOLDER_LENGTH = 8;
/** Lowercase letters force byte mode — the mode a `bitcoin:` URI, creq, or
 * offer encodes in — so `length` maps to the same QR version as real data.
 * Digit-only junk packs three digits per ten bits and renders a far sparser
 * code than the payload it stands in for. */
const JUNK_CHARSET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export interface QrPlaceholderFrame {
  /** SVG path: one horizontal stroke per run of dark modules. */
  d: string;
  /** Stroke width = module edge in points. */
  cellSize: number;
  /** Modules per side (QR version 1 = 21). */
  modules: number;
}

/** Deterministic noise for `seed` (an LCG — no crypto, no meaning). Same seed
 * → same numbers, so cached frames are stable. */
function noise(seed: number): () => number {
  let state = Math.imul(seed + 1, 0x9e3779b1) >>> 0;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state >>> 16;
  };
}

/** Deterministic junk of `length` chars for `seed`. */
export function qrJunkPayload(seed: number, length: number): string {
  const next = noise(seed);
  let out = '';
  for (let i = 0; i < length; i++) out += JUNK_CHARSET[next() % JUNK_CHARSET.length];
  return out;
}

/** The run-length path both the live QR (`QrMatrix`) and the placeholder
 * draw for a module matrix (`M x y L x y` per run, stroked at `cellSize`),
 * so the placeholder renders with the live QR's exact stroke geometry. */
export function qrMatrixPath(
  data: ArrayLike<number>,
  modules: number,
  size: number
): { d: string; cellSize: number } {
  const cellSize = size / modules;
  let d = '';
  for (let row = 0; row < modules; row++) {
    const y = cellSize / 2 + cellSize * row;
    let drawing = false;
    for (let col = 0; col < modules; col++) {
      if (data[row * modules + col]) {
        if (!drawing) {
          d += `M${cellSize * col} ${y} `;
          drawing = true;
        }
        if (col === modules - 1) d += `L${cellSize * modules} ${y} `;
      } else if (drawing) {
        d += `L${cellSize * col} ${y} `;
        drawing = false;
      }
    }
  }
  return { d, cellSize };
}

/** Encode `value` and draw it at `size` points. Throws on input `qrcode`
 * cannot encode (empty, or over capacity at `QR_ECL`). */
export function encodeQrPath(value: string, size: number): QrPlaceholderFrame {
  const { modules } = createQrCode(value, { errorCorrectionLevel: QR_ECL });
  return { modules: modules.size, ...qrMatrixPath(modules.data, modules.size, size) };
}

/**
 * `encodeQrPath`, remembering what it draws for `parts`: an animated code shows
 * them over and over, several times a second, and each costs tens of
 * milliseconds to encode. Anything else is encoded and not kept, so a static
 * code (no parts) holds nothing, and a new payload's parts come with a new
 * memory.
 */
export function createQrPathCache(parts: readonly string[]): typeof encodeQrPath {
  const drawn = new Map<string, QrPlaceholderFrame>();
  return (value, size) => {
    if (!parts.includes(value)) return encodeQrPath(value, size);
    const key = `${size}:${value}`;
    const frame = drawn.get(key) ?? encodeQrPath(value, size);
    drawn.set(key, frame);
    return frame;
  };
}

const frameCache = new Map<string, readonly QrPlaceholderFrame[]>();

/** `count` junk frames mimicking a payload of `length` chars drawn at `size`
 * points. Cached per (length, size, count). */
export function qrPlaceholderFrames(
  length: number,
  size: number,
  count = QR_PLACEHOLDER_FRAME_COUNT
): readonly QrPlaceholderFrame[] {
  const junkLength = Math.min(
    MAX_PLACEHOLDER_LENGTH,
    Math.max(MIN_PLACEHOLDER_LENGTH, Math.round(length))
  );
  const key = `${junkLength}:${size}:${count}`;
  const cached = frameCache.get(key);
  if (cached) return cached;
  const { modules } = createQrCode(qrJunkPayload(0, junkLength), {
    errorCorrectionLevel: QR_ECL,
    maskPattern: 0,
  });
  const frames = Array.from({ length: count }, (_, seed) => {
    const next = noise(seed);
    const data = modules.data.map((dark, i) => (modules.reservedBit[i] ? dark : next() & 1));
    return { modules: modules.size, ...qrMatrixPath(data, modules.size, size) };
  });
  frameCache.set(key, frames);
  return frames;
}

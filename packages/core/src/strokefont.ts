/**
 * A single-stroke engraving font, defined as polylines.
 *
 * Not a typeface. Real glyph outlines would mean bundling a TTF and a parser to
 * flatten its beziers, and the result would still have to be stroked or filled
 * to become geometry. A stroke font is the shape a router or an engraver would
 * cut, which is exactly what a raised nameplate wants, and it carries no font
 * licensing question at all.
 *
 * Glyphs live on a lattice: x from 0 to 3, y from 0 (baseline) to 6 (cap
 * height). Coordinates are normalised on use, so the lattice stays readable and
 * checkable here.
 */

export type StrokePoint = [number, number];
export type Glyph = { strokes: StrokePoint[][]; advance: number };

const CAP = 6;
const ADVANCE = 4;

const g = (advance: number, ...strokes: StrokePoint[][]): Glyph => ({ strokes, advance });

export const STROKE_FONT: Record<string, Glyph> = {
  ' ': g(2.4),

  A: g(ADVANCE, [[0, 0], [0, 4], [1.5, 6], [3, 4], [3, 0]], [[0, 2], [3, 2]]),
  B: g(ADVANCE, [[0, 0], [0, 6], [2, 6], [3, 5], [3, 4], [2, 3], [0, 3]],
                [[2, 3], [3, 2], [3, 1], [2, 0], [0, 0]]),
  C: g(ADVANCE, [[3, 5], [2, 6], [1, 6], [0, 5], [0, 1], [1, 0], [2, 0], [3, 1]]),
  D: g(ADVANCE, [[0, 0], [0, 6], [2, 6], [3, 5], [3, 1], [2, 0], [0, 0]]),
  E: g(ADVANCE, [[3, 6], [0, 6], [0, 0], [3, 0]], [[0, 3], [2, 3]]),
  F: g(ADVANCE, [[3, 6], [0, 6], [0, 0]], [[0, 3], [2, 3]]),
  G: g(ADVANCE, [[3, 5], [2, 6], [1, 6], [0, 5], [0, 1], [1, 0], [2, 0], [3, 1], [3, 3], [1.8, 3]]),
  H: g(ADVANCE, [[0, 6], [0, 0]], [[3, 6], [3, 0]], [[0, 3], [3, 3]]),
  I: g(2.6, [[0, 6], [2, 6]], [[1, 6], [1, 0]], [[0, 0], [2, 0]]),
  J: g(ADVANCE, [[3, 6], [3, 1], [2, 0], [1, 0], [0, 1]]),
  K: g(ADVANCE, [[0, 6], [0, 0]], [[3, 6], [0, 3], [3, 0]]),
  L: g(ADVANCE, [[0, 6], [0, 0], [3, 0]]),
  M: g(4.4, [[0, 0], [0, 6], [1.6, 3.2], [3.2, 6], [3.2, 0]]),
  N: g(ADVANCE, [[0, 0], [0, 6], [3, 0], [3, 6]]),
  O: g(ADVANCE, [[1, 6], [2, 6], [3, 5], [3, 1], [2, 0], [1, 0], [0, 1], [0, 5], [1, 6]]),
  P: g(ADVANCE, [[0, 0], [0, 6], [2, 6], [3, 5], [3, 4], [2, 3], [0, 3]]),
  Q: g(ADVANCE, [[1, 6], [2, 6], [3, 5], [3, 1], [2, 0], [1, 0], [0, 1], [0, 5], [1, 6]],
                [[1.9, 1.4], [3.1, 0]]),
  R: g(ADVANCE, [[0, 0], [0, 6], [2, 6], [3, 5], [3, 4], [2, 3], [0, 3]], [[1.4, 3], [3, 0]]),
  S: g(ADVANCE, [[3, 5], [2, 6], [1, 6], [0, 5], [0, 4], [1, 3], [2, 3],
                 [3, 2], [3, 1], [2, 0], [1, 0], [0, 1]]),
  T: g(ADVANCE, [[0, 6], [3, 6]], [[1.5, 6], [1.5, 0]]),
  U: g(ADVANCE, [[0, 6], [0, 1], [1, 0], [2, 0], [3, 1], [3, 6]]),
  V: g(ADVANCE, [[0, 6], [1.5, 0], [3, 6]]),
  W: g(4.6, [[0, 6], [0.8, 0], [1.7, 3.6], [2.6, 0], [3.4, 6]]),
  X: g(ADVANCE, [[0, 6], [3, 0]], [[0, 0], [3, 6]]),
  Y: g(ADVANCE, [[0, 6], [1.5, 3], [3, 6]], [[1.5, 3], [1.5, 0]]),
  Z: g(ADVANCE, [[0, 6], [3, 6], [0, 0], [3, 0]]),

  0: g(ADVANCE, [[1, 6], [2, 6], [3, 5], [3, 1], [2, 0], [1, 0], [0, 1], [0, 5], [1, 6]],
                [[0.4, 1.2], [2.6, 4.8]]),
  1: g(2.8, [[0.2, 4.8], [1.3, 6], [1.3, 0]], [[0.2, 0], [2.4, 0]]),
  2: g(ADVANCE, [[0, 5], [1, 6], [2, 6], [3, 5], [3, 4], [0, 0], [3, 0]]),
  3: g(ADVANCE, [[0, 6], [3, 6], [1.4, 3.4]],
                [[1.4, 3.4], [3, 2.6], [3, 1], [2, 0], [1, 0], [0, 1]]),
  4: g(ADVANCE, [[2.2, 0], [2.2, 6], [0, 2], [3, 2]]),
  5: g(ADVANCE, [[3, 6], [0, 6], [0, 3.4], [2, 3.4], [3, 2.6], [3, 1], [2, 0], [1, 0], [0, 1]]),
  6: g(ADVANCE, [[3, 5], [2, 6], [1, 6], [0, 5], [0, 1], [1, 0], [2, 0],
                 [3, 1], [3, 2], [2, 3], [1, 3], [0, 2]]),
  7: g(ADVANCE, [[0, 6], [3, 6], [1, 0]]),
  8: g(ADVANCE, [[1, 3], [0, 4], [0, 5], [1, 6], [2, 6], [3, 5], [3, 4], [2, 3], [1, 3],
                 [0, 2], [0, 1], [1, 0], [2, 0], [3, 1], [3, 2], [2, 3]]),
  9: g(ADVANCE, [[0, 1], [1, 0], [2, 0], [3, 1], [3, 5], [2, 6], [1, 6],
                 [0, 5], [0, 4], [1, 3], [2, 3], [3, 4]]),

  '.': g(2, [[0.7, 0], [1.3, 0]]),
  ',': g(2, [[1.3, 0.7], [0.7, -0.8]]),
  '-': g(3.2, [[0.3, 3], [2.5, 3]]),
  "'": g(1.8, [[0.8, 6], [0.8, 4.6]]),
  ':': g(2, [[1, 1], [1, 1.5]], [[1, 3.4], [1, 3.9]]),
  '/': g(ADVANCE, [[0, 0], [3, 6]]),
  '(': g(2.6, [[2, 6], [1, 4.4], [1, 1.6], [2, 0]]),
  ')': g(2.6, [[0.6, 6], [1.6, 4.4], [1.6, 1.6], [0.6, 0]]),
  '°': g(2.8, [[1.9, 4.8], [1.9, 5.6], [1.2, 6], [0.5, 5.6], [0.5, 4.8], [1.2, 4.4], [1.9, 4.8]]),
};

export interface LaidOutStroke {
  /** Points in em units: x rightwards from 0, y up from the baseline, cap at 1. */
  points: StrokePoint[];
}

export interface TextLayout {
  strokes: LaidOutStroke[];
  /** Total advance, in em units. */
  widthEm: number;
}

/**
 * Lays a string out into strokes, normalised so cap height is exactly 1.
 *
 * Unknown characters advance as a space rather than throwing: a place name can
 * contain anything, and a gap is a better failure than no label.
 */
export function layoutText(text: string, letterSpacing = 0.12): TextLayout {
  const strokes: LaidOutStroke[] = [];
  let pen = 0;

  for (const char of text.toUpperCase()) {
    const glyph = STROKE_FONT[char] ?? STROKE_FONT[' '];
    for (const stroke of glyph.strokes) {
      strokes.push({ points: stroke.map(([x, y]) => [(pen + x) / CAP, y / CAP]) });
    }
    pen += glyph.advance + letterSpacing * CAP;
  }

  return { strokes, widthEm: Math.max(0, (pen - letterSpacing * CAP) / CAP) };
}

/** Width of a string at a given cap height, in the same units. */
export function measureText(text: string, capHeight: number, letterSpacing = 0.12): number {
  return layoutText(text, letterSpacing).widthEm * capHeight;
}

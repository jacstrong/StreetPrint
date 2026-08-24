import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SPEC } from '@street-print/spec';
import { buildLabelPlate, DEFAULT_LABEL, formatCoordinates } from './label.ts';
import { layoutText, measureText, STROKE_FONT } from './strokefont.ts';
import { makeFrame } from './frame.ts';
import { validateMesh, isPrintable } from './validate.ts';

const bbox = { west: -110.828, south: 39.588, east: -110.793, north: 39.611 };
const frame = makeFrame(bbox, 1670, 1790, { ...DEFAULT_SPEC.print, sizeMm: 150 });

test('the font covers everything a place name needs', () => {
  const needed = ['ABCDEFGHIJKLMNOPQRSTUVWXYZ', '0123456789', ' .,-:/()', "'", '\u00b0'].join('');
  for (const ch of needed) {
    assert.ok(STROKE_FONT[ch], `missing glyph for ${JSON.stringify(ch)}`);
  }
});

test('every glyph has strokes and a sane advance', () => {
  for (const [ch, glyph] of Object.entries(STROKE_FONT)) {
    assert.ok(glyph.advance > 0 && glyph.advance < 8, `${ch}: advance ${glyph.advance}`);
    if (ch === ' ') continue;
    assert.ok(glyph.strokes.length > 0, `${ch} has no strokes`);
    for (const stroke of glyph.strokes) {
      assert.ok(stroke.length >= 2, `${ch} has a stroke with one point`);
      for (const [x, y] of stroke) {
        assert.ok(x >= -0.5 && x <= 5, `${ch}: x ${x} outside the lattice`);
        assert.ok(y >= -1 && y <= 6.5, `${ch}: y ${y} outside the lattice`);
      }
    }
  }
});

test('text lays out left to right without overlapping itself', () => {
  const layout = layoutText('AB');
  const xs = layout.strokes.flatMap((s) => s.points.map(([x]) => x));
  assert.ok(Math.max(...xs) > 0.5, 'the second glyph should be to the right of the first');
  assert.ok(layout.widthEm > 1, `two glyphs should be wider than one em, got ${layout.widthEm}`);
});

test('an unknown character advances rather than throwing', () => {
  const known = layoutText('AA');
  const withOdd = layoutText('A\u2603A');       // a snowman
  assert.ok(withOdd.widthEm > known.widthEm, 'the unknown glyph should still take space');
  assert.equal(withOdd.strokes.length, known.strokes.length, 'and draw nothing');
});

test('measured width scales with cap height', () => {
  assert.ok(Math.abs(measureText('PRICE', 10) - measureText('PRICE', 5) * 2) < 1e-9);
});

test('a nameplate is a closed, printable solid', () => {
  const label = buildLabelPlate(frame, {
    ...DEFAULT_LABEL, title: 'Price, Utah', subtitle: formatCoordinates(39.5994, -110.8107),
  });
  assert.ok(label);
  const r = validateMesh(label!.plate);
  assert.ok(isPrintable(r),
    `boundary=${r.boundaryEdges} nonManifold=${r.nonManifoldEdges} outward=${r.outwardNormals} degenerate=${r.degenerateTriangles}`);
  assert.ok(r.volumeMm3 > 0);
});

test('lettering alone is also closed, for its own filament', () => {
  const label = buildLabelPlate(frame, { ...DEFAULT_LABEL, title: 'Venice' })!;
  const r = validateMesh(label.lettering);
  assert.ok(isPrintable(r),
    `boundary=${r.boundaryEdges} nonManifold=${r.nonManifoldEdges} outward=${r.outwardNormals}`);
});

test('lettering stands proud of the plate and stays on it', () => {
  const opts = { ...DEFAULT_LABEL, title: 'Seattle', thicknessMm: 3, reliefMm: 0.6 };
  const label = buildLabelPlate(frame, opts)!;

  let minZ = Infinity, maxZ = -Infinity, minY = Infinity, maxX = -Infinity;
  const p = label.lettering.positions;
  for (let i = 0; i < p.length; i += 3) {
    minZ = Math.min(minZ, p[i + 2]); maxZ = Math.max(maxZ, p[i + 2]);
    minY = Math.min(minY, p[i + 1]); maxX = Math.max(maxX, p[i]);
  }
  assert.ok(Math.abs(minZ - opts.thicknessMm) < 1e-6, 'lettering should start at the plate top');
  assert.ok(Math.abs(maxZ - (opts.thicknessMm + opts.reliefMm)) < 1e-6);
  assert.ok(maxX <= frame.widthMm / 2, 'lettering must not overhang the plate');
  assert.ok(minY >= -frame.heightMm / 2 - opts.plateDepthMm, 'lettering must stay on the plate');
});

test('a long title is shrunk to fit rather than overflowing', () => {
  const short = buildLabelPlate(frame, { ...DEFAULT_LABEL, title: 'Ely' })!;
  const long = buildLabelPlate(frame, {
    ...DEFAULT_LABEL, title: 'Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch',
  })!;

  const extent = (m: { positions: Float32Array }) => {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < m.positions.length; i += 3) {
      lo = Math.min(lo, m.positions[i]); hi = Math.max(hi, m.positions[i]);
    }
    return hi - lo;
  };
  assert.ok(extent(long.lettering) <= frame.widthMm, 'the long name must fit the plate');
  assert.ok(extent(long.lettering) > extent(short.lettering), 'but still use the space');
});

test('an empty title produces no plate at all', () => {
  assert.equal(buildLabelPlate(frame, { ...DEFAULT_LABEL, title: '   ' }), null);
});

test('coordinates are formatted with hemispheres', () => {
  assert.match(formatCoordinates(39.5994, -110.8107), /39\.599°N/);
  assert.match(formatCoordinates(39.5994, -110.8107), /110\.811°W/);
  assert.match(formatCoordinates(-22.95, 43.21), /22\.950°S/);
  assert.match(formatCoordinates(-22.95, 43.21), /43\.210°E/);
});

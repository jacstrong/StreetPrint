/**
 * Outlier repair for elevation rasters.
 *
 * Public terrain tiles contain genuine bad pixels. One z15 tile over Seattle
 * carries 54 samples between -16 km and -23 km in a wedge at its corner, and the
 * surrounding tiles contribute a scatter of -200 m to -1000 m values into water
 * that is really 3 m deep. A single one of these blows out the model's vertical
 * range and produces an unprintable spike, so cleaning is not optional.
 *
 * Three tiers, cheapest and safest first:
 *   1. physical bounds  -- cannot reject real data
 *   2. gross global gate -- catches large contiguous corruption
 *   3. local continuity  -- catches isolated spikes that pass both of the above
 *
 * Tier 3 is the one that matters. Terrain is continuous: a real sample sits
 * within roughly one gradient step of its neighbours, even at a summit. Anything
 * many steps outside its own neighbourhood is not terrain. That test adapts to
 * scale on its own, so it works at 3 m/sample downtown and 60 m/sample on a
 * mountain without tuning.
 */

/** Physically possible elevations on Earth, with margin. Never rejects real data. */
const MIN_PLAUSIBLE_M = -11_000;
const MAX_PLAUSIBLE_M = 8_900;

/** How many typical local gradient steps a sample may sit outside its neighbours. */
const SPIKE_STEPS = 10;
/** Floor for the spike tolerance, so dead-flat terrain does not trip on noise. */
const SPIKE_FLOOR_M = 20;

export interface CleanResult {
  repaired: number;
  minM: number;
  maxM: number;
}

export function despikeGrid(data: Float32Array, width: number, height: number): CleanResult {
  const n = data.length;
  const valid = new Uint8Array(n).fill(1);

  // --- Tier 1: physically impossible.
  for (let i = 0; i < n; i++) {
    const v = data[i];
    if (!Number.isFinite(v) || v < MIN_PLAUSIBLE_M || v > MAX_PLAUSIBLE_M) valid[i] = 0;
  }

  const survivors: number[] = [];
  const stride = Math.max(1, Math.floor(n / 20000));
  for (let i = 0; i < n; i += stride) if (valid[i]) survivors.push(data[i]);
  survivors.sort((a, b) => a - b);

  if (survivors.length >= 8) {
    const q = (p: number) => survivors[Math.min(survivors.length - 1, Math.floor(p * survivors.length))];
    const spread = q(0.999) - q(0.001);

    // --- Tier 2: gross global gate. Deliberately wide -- only large-scale
    //     corruption should trip it, never a legitimate peak or trench.
    const lo = q(0.001) - 3 * spread - 500;
    const hi = q(0.999) + 3 * spread + 500;
    for (let i = 0; i < n; i++) {
      if (valid[i] && (data[i] < lo || data[i] > hi)) valid[i] = 0;
    }

    // --- Tier 3: local continuity.
    const tolerance = SPIKE_STEPS * typicalGradientStep(data, valid, width, height) + SPIKE_FLOOR_M;
    const flagged: number[] = [];
    const buf = new Float64Array(8);
    for (let j = 0; j < height; j++) {
      for (let i = 0; i < width; i++) {
        const k = j * width + i;
        if (!valid[k]) continue;
        const count = gatherNeighbours(data, valid, width, height, i, j, buf);
        if (count < 3) continue;
        // Median, not min/max: a short run of bad samples cannot hide itself,
        // because most of the 8 neighbours are still good.
        if (Math.abs(data[k] - median(buf, count)) > tolerance) flagged.push(k);
      }
    }
    for (const k of flagged) valid[k] = 0;
  }

  let repaired = 0;
  for (let i = 0; i < n; i++) if (!valid[i]) repaired++;

  // --- Inpaint from valid neighbours, growing inward one ring per pass.
  if (repaired > 0 && repaired < n) {
    for (let pass = 0; pass < 64; pass++) {
      const promoted: number[] = [];
      for (let j = 0; j < height; j++) {
        for (let i = 0; i < width; i++) {
          const k = j * width + i;
          if (valid[k]) continue;
          let sum = 0, count = 0;
          if (i > 0 && valid[k - 1]) { sum += data[k - 1]; count++; }
          if (i < width - 1 && valid[k + 1]) { sum += data[k + 1]; count++; }
          if (j > 0 && valid[k - width]) { sum += data[k - width]; count++; }
          if (j < height - 1 && valid[k + width]) { sum += data[k + width]; count++; }
          if (count > 0) { data[k] = sum / count; promoted.push(k); }
        }
      }
      if (promoted.length === 0) break;
      for (const k of promoted) valid[k] = 1;
    }
  }

  // Anything still unreachable (a wholly bad grid) falls back to the median.
  if (survivors.length > 0) {
    const med = survivors[Math.floor(survivors.length / 2)];
    for (let i = 0; i < n; i++) if (!valid[i]) data[i] = med;
  }

  let minM = Infinity, maxM = -Infinity;
  for (let i = 0; i < n; i++) {
    if (data[i] < minM) minM = data[i];
    if (data[i] > maxM) maxM = data[i];
  }
  return { repaired, minM, maxM };
}

/** Median absolute difference between horizontally adjacent samples. */
function typicalGradientStep(
  data: Float32Array, valid: Uint8Array, width: number, height: number,
): number {
  const steps: number[] = [];
  const rowStride = Math.max(1, Math.floor(height / 128));
  for (let j = 0; j < height; j += rowStride) {
    for (let i = 1; i < width; i++) {
      const k = j * width + i;
      if (valid[k] && valid[k - 1]) steps.push(Math.abs(data[k] - data[k - 1]));
    }
  }
  if (steps.length === 0) return 0;
  steps.sort((a, b) => a - b);
  return steps[Math.floor(steps.length / 2)];
}

function gatherNeighbours(
  data: Float32Array, valid: Uint8Array, width: number, height: number,
  i: number, j: number, out: Float64Array,
): number {
  let count = 0;
  for (let dj = -1; dj <= 1; dj++) {
    const y = j + dj;
    if (y < 0 || y >= height) continue;
    for (let di = -1; di <= 1; di++) {
      if (di === 0 && dj === 0) continue;
      const x = i + di;
      if (x < 0 || x >= width) continue;
      const k = y * width + x;
      if (valid[k]) out[count++] = data[k];
    }
  }
  return count;
}

function median(buf: Float64Array, count: number): number {
  // Insertion sort: count is at most 8.
  for (let a = 1; a < count; a++) {
    const v = buf[a];
    let b = a - 1;
    while (b >= 0 && buf[b] > v) { buf[b + 1] = buf[b]; b--; }
    buf[b + 1] = v;
  }
  return count % 2 ? buf[(count - 1) >> 1] : (buf[count / 2 - 1] + buf[count / 2]) / 2;
}

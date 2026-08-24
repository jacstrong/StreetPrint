import type { PrintSettings } from '@street-print/spec';
import type { ModelFrame } from './frame.ts';
import { scaleDenominator } from './frame.ts';
import type { MeshReport } from './validate.ts';

export interface Warning {
  level: 'info' | 'warn' | 'error';
  code: string;
  message: string;
}

export interface PrintAnalysis {
  scale: number;
  mmPerMeter: number;
  /** Smallest real-world width that survives as a printable wall, in metres. */
  minFeatureM: number;
  minWallMm: number;
  reliefM: number;
  reliefMm: number;
  footprintMm: [number, number];
  volumeCm3: number;
  /** Rough PLA mass. Solid figure is exact; the infill figure is an estimate. */
  massSolidG: number;
  massTypicalG: number;
  /** What it will actually cost to print, approximately. */
  job: JobEstimate;
  warnings: Warning[];
}

export interface JobSettings {
  layerHeightMm: number;
  /** Average print speed, mm/s. */
  speedMmS: number;
  /** Infill density, 0..1. */
  infill: number;
  filamentDiameterMm: number;
  filamentPricePerKg: number;
}

export interface JobEstimate {
  /** Share of the bounding volume that actually gets material. */
  fillFraction: number;
  extrudedCm3: number;
  massG: number;
  filamentM: number;
  hours: number;
  cost: number;
  layers: number;
}

export const DEFAULT_JOB: JobSettings = {
  layerHeightMm: 0.2,
  speedMmS: 120,
  infill: 0.15,
  filamentDiameterMm: 1.75,
  filamentPricePerKg: 24,
};

/**
 * What the print will actually cost in time, filament and money.
 *
 * The fill fraction is derived from the model's own surface area rather than
 * assumed. A terrain model is nearly all shell -- a crinkled surface over a thin
 * base -- so a flat "about a third of solid" guess is wrong in both directions
 * depending on how rugged the ground is. Shell volume is surface area times wall
 * thickness, and only what is left over gets infill.
 *
 * Time is extruded volume over volumetric flow, plus a fixed cost per layer.
 * It will not match a slicer exactly; it is meant to tell you whether this is a
 * two-hour print or a two-day one before you commit.
 */
export function estimateJob(
  volumeMm3: number, surfaceAreaMm2: number, heightMm: number,
  print: PrintSettings, job: JobSettings = DEFAULT_JOB,
): JobEstimate {
  const wallMm = print.nozzleMm * print.minPerimeters;
  const shellMm3 = Math.min(volumeMm3, surfaceAreaMm2 * wallMm);
  const coreMm3 = Math.max(0, volumeMm3 - shellMm3);
  const extrudedMm3 = shellMm3 + coreMm3 * job.infill;

  const filamentArea = Math.PI * (job.filamentDiameterMm / 2) ** 2;
  const filamentM = extrudedMm3 / filamentArea / 1000;
  const massG = (extrudedMm3 / 1000) * PLA_DENSITY_G_CM3;

  const flowMm3S = print.nozzleMm * job.layerHeightMm * job.speedMmS * FLOW_EFFICIENCY;
  const layers = Math.max(1, Math.ceil(heightMm / job.layerHeightMm));
  const seconds = extrudedMm3 / Math.max(0.1, flowMm3S) + layers * LAYER_OVERHEAD_S;

  return {
    fillFraction: volumeMm3 > 0 ? extrudedMm3 / volumeMm3 : 0,
    extrudedCm3: extrudedMm3 / 1000,
    massG,
    filamentM,
    hours: seconds / 3600,
    cost: (massG / 1000) * job.filamentPricePerKg,
    layers,
  };
}

const PLA_DENSITY_G_CM3 = 1.24;

/**
 * Fraction of a layer's time actually spent extruding.
 *
 * The rest goes on acceleration, travel and retraction. Terrain is one long
 * sparse contour after another, so it fares worse than a solid block.
 */
const FLOW_EFFICIENCY = 0.55;
/** Fixed cost per layer for the Z move and the first travel. */
const LAYER_OVERHEAD_S = 1.2;

export function analysePrint(
  frame: ModelFrame,
  report: MeshReport,
  print: PrintSettings,
  bedMm = 256,
  job: JobSettings = DEFAULT_JOB,
): PrintAnalysis {
  const minWallMm = print.nozzleMm * print.minPerimeters;
  const minFeatureM = minWallMm / frame.mmPerMeter;
  const reliefM = frame.maxElevM - frame.minElevM;
  const reliefMm = reliefM * frame.mmPerMeter * frame.zExaggeration;
  const volumeCm3 = report.volumeMm3 / 1000;

  const warnings: Warning[] = [];

  if (minFeatureM > 25) {
    warnings.push({
      level: 'warn', code: 'coarse-scale',
      message: `At 1:${Math.round(scaleDenominator(frame))}, anything narrower than ` +
        `${minFeatureM.toFixed(0)} m will not print. Individual buildings and streets ` +
        `will not resolve -- reduce the area or increase the model size.`,
    });
  } else if (minFeatureM > 8) {
    warnings.push({
      level: 'info', code: 'moderate-scale',
      message: `Features narrower than ${minFeatureM.toFixed(1)} m will not print. ` +
        `Downtown blocks will read well; individual houses will not.`,
    });
  }

  if (reliefMm < 1) {
    warnings.push({
      level: 'warn', code: 'flat',
      message: `Only ${reliefMm.toFixed(2)} mm of relief across the whole model ` +
        `(${reliefM.toFixed(0)} m real). This will look flat -- raise the vertical ` +
        `exaggeration or pick somewhere hillier.`,
    });
  }

  if (reliefMm > frame.widthMm * 0.6) {
    warnings.push({
      level: 'info', code: 'exaggerated',
      message: `Vertical exaggeration of ${frame.zExaggeration}x is producing dramatic ` +
        `relief. Check for overhangs that need supports.`,
    });
  }

  const longest = Math.max(frame.widthMm, frame.heightMm);
  if (longest > bedMm) {
    warnings.push({
      level: 'error', code: 'oversize',
      message: `${longest.toFixed(0)} mm exceeds a ${bedMm} mm bed. Reduce the size, ` +
        `or split it into interlocking tiles.`,
    });
  }

  const estimate = estimateJob(
    report.volumeMm3, report.surfaceAreaMm2,
    frame.baseThicknessMm + reliefMm, print, job,
  );

  if (estimate.hours > 24) {
    warnings.push({
      level: 'warn', code: 'long-print',
      message: `Roughly ${estimate.hours.toFixed(0)} hours of printing. Consider a smaller ` +
        `model, a coarser layer height, or splitting it into tiles to print in batches.`,
    });
  }

  return {
    scale: scaleDenominator(frame),
    mmPerMeter: frame.mmPerMeter,
    minFeatureM, minWallMm,
    reliefM, reliefMm,
    footprintMm: [frame.widthMm, frame.heightMm],
    volumeCm3,
    massSolidG: volumeCm3 * PLA_DENSITY_G_CM3,
    massTypicalG: estimate.massG,
    job: estimate,
    warnings,
  };
}

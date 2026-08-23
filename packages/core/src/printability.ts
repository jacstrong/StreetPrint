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
  warnings: Warning[];
}

const PLA_DENSITY_G_CM3 = 1.24;
/** Terrain models are mostly base slab + thin shell; ~35% of solid is typical
 *  for 15% infill with two perimeters. Approximate, and labelled as such. */
const TYPICAL_FILL = 0.35;

export function analysePrint(
  frame: ModelFrame,
  report: MeshReport,
  print: PrintSettings,
  bedMm = 256,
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
        `or split into tiles once multi-part tiling lands.`,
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
    massTypicalG: volumeCm3 * PLA_DENSITY_G_CM3 * TYPICAL_FILL,
    warnings,
  };
}

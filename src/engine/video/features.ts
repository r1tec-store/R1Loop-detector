/**
 * Per-frame visual fingerprint and pairwise similarity measurements.
 */
import type { FrameFeatures, RgbaFrame, SimilarityMetrics, FlowField, MotionContinuity } from '../types';
import {
  aHash,
  bhattacharyya,
  dHash,
  hamming64,
  hsvHistogram,
  l1Half,
  ncc,
  normalizeVector,
  pHash,
  resizeArea,
  rgbaToLuma,
  rgbaToSmallRgb,
  sobelDescriptor,
  ssim,
} from '../image/image';
import { lucasKanade, flowEndpointError } from '../image/flow';

export function computeFrameFeatures(frame: RgbaFrame): FrameFeatures {
  const { size, data } = frame;
  const luma = rgbaToLuma(data, size);
  const l64f = resizeArea(luma, size, 64);
  const l32 = resizeArea(l64f, 64, 32);
  const l8 = resizeArea(l32, 32, 8);
  const n32 = normalizeVector(l32);
  const n8 = normalizeVector(l8);
  const sob = sobelDescriptor(l64f, 64);
  const l64 = new Uint8Array(64 * 64);
  for (let i = 0; i < l64.length; i++) l64[i] = Math.max(0, Math.min(255, Math.round(l64f[i])));
  const rgb16 = rgbaToSmallRgb(data, size, 16);
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < 256; i++) {
    r += rgb16[i * 3];
    g += rgb16[i * 3 + 1];
    b += rgb16[i * 3 + 2];
  }
  return {
    frameIndex: frame.frameIndex,
    time: frame.time,
    g32: n32.vec,
    g8: n8.vec,
    phash: pHash(l32),
    dhash: dHash(l64f, 64),
    ahash: aHash(l8),
    hsv: hsvHistogram(data, size, Math.max(1, Math.round(size / 64))),
    edges: sob.hist,
    edgeDensity: sob.density,
    brightness: n32.mean,
    contrast: n32.std,
    meanRgb: [r / 256, g / 256, b / 256],
    l64,
    rgb16,
  };
}

/**
 * Fast combined visual distance in ~[0, 1] used to build the self-similarity matrix.
 * Mixes brightness-normalized structure (32x32 and 8x8 NCC), perceptual hashes,
 * colour distribution and edge/texture orientation.
 */
export function frameDistance(a: FrameFeatures, b: FrameFeatures): number {
  const s32 = 1 - ncc(a.g32, b.g32);
  const s8 = 1 - ncc(a.g8, b.g8);
  const ph = hamming64(a.phash, b.phash) / 64;
  const dh = hamming64(a.dhash, b.dhash) / 64;
  let hist = 0;
  for (let i = 0; i < 256; i++) hist += Math.sqrt(a.hsv[i] * b.hsv[i]);
  const hd = Math.sqrt(Math.max(0, 1 - hist));
  const ed = l1Half(a.edges, b.edges);
  // brightness/contrast are normalized out of the NCC terms; add a small absolute term so
  // a fade to black does not match a bright frame.
  const bd = Math.min(1, Math.abs(a.brightness - b.brightness) / 64);
  return 0.32 * Math.min(1, s32) + 0.14 * Math.min(1, s8) + 0.16 * ph + 0.1 * dh + 0.14 * hd + 0.06 * ed + 0.08 * bd;
}

export function similarityMetrics(a: FrameFeatures, b: FrameFeatures): SimilarityMetrics {
  let colorDiff = 0;
  for (let i = 0; i < a.rgb16.length; i++) colorDiff += Math.abs(a.rgb16[i] - b.rgb16[i]);
  colorDiff /= a.rgb16.length;
  return {
    ncc: ncc(a.g32, b.g32),
    ssim: ssim(a.l64, b.l64, 64),
    phashDistance: hamming64(a.phash, b.phash),
    dhashDistance: hamming64(a.dhash, b.dhash),
    ahashDistance: hamming64(a.ahash, b.ahash),
    histDistance: bhattacharyya(a.hsv, b.hsv),
    colorDiff,
    brightnessDiff: Math.abs(a.brightness - b.brightness),
    edgeDistance: l1Half(a.edges, b.edges),
  };
}

export function averageMetrics(list: SimilarityMetrics[]): SimilarityMetrics {
  const keys: (keyof SimilarityMetrics)[] = [
    'ncc',
    'ssim',
    'phashDistance',
    'dhashDistance',
    'ahashDistance',
    'histDistance',
    'colorDiff',
    'brightnessDiff',
    'edgeDistance',
  ];
  const out = {} as SimilarityMetrics;
  for (const k of keys) out[k] = list.length ? list.reduce((s, m) => s + m[k], 0) / list.length : 0;
  return out;
}

export function lumaF32(f: FrameFeatures): Float32Array {
  const out = new Float32Array(f.l64.length);
  for (let i = 0; i < out.length; i++) out[i] = f.l64[i];
  return out;
}

export function flowBetween(a: FrameFeatures, b: FrameFeatures): FlowField {
  return lucasKanade(lumaF32(a), lumaF32(b), 64);
}

/**
 * Motion continuity across a seam: compares the flow last->first (what the loop plays)
 * with the flow last->next (what the source naturally plays).
 */
export function motionContinuity(seamFlow: FlowField, naturalFlow: FlowField): MotionContinuity {
  const epe = flowEndpointError(seamFlow, naturalFlow);
  const na = Math.hypot(seamFlow.meanDx, seamFlow.meanDy);
  const nb = Math.hypot(naturalFlow.meanDx, naturalFlow.meanDy);
  const cos = na > 1e-3 && nb > 1e-3 ? (seamFlow.meanDx * naturalFlow.meanDx + seamFlow.meanDy * naturalFlow.meanDy) / (na * nb) : 1;
  let hs = 0;
  for (let i = 0; i < 8; i++) hs += Math.sqrt(seamFlow.dirHist[i] * naturalFlow.dirHist[i]);
  const bothStill = seamFlow.meanMagnitude < 0.05 && naturalFlow.meanMagnitude < 0.05;
  return {
    endpointError: epe,
    directionCosine: cos,
    magnitudeRatio: naturalFlow.meanMagnitude > 1e-3 ? seamFlow.meanMagnitude / naturalFlow.meanMagnitude : seamFlow.meanMagnitude < 1e-3 ? 1 : 99,
    dirHistSimilarity: bothStill ? 1 : hs,
    naturalMagnitude: naturalFlow.meanMagnitude,
  };
}

/** Seam quality 0..1 from measured similarity & motion continuity. */
export function videoSeamQuality(sim: SimilarityMetrics, motion: MotionContinuity | null): number {
  const s = Math.max(0, Math.min(1, (sim.ssim - 0.5) / 0.5));
  const n = Math.max(0, Math.min(1, (sim.ncc - 0.6) / 0.4));
  const c = Math.max(0, 1 - sim.colorDiff / 40);
  let q = 0.4 * s + 0.35 * n + 0.25 * c;
  if (motion) {
    const scale = Math.max(0.5, motion.naturalMagnitude);
    const m = Math.max(0, 1 - motion.endpointError / (2 * scale));
    q = 0.75 * q + 0.25 * m;
  }
  return Math.max(0, Math.min(1, q));
}

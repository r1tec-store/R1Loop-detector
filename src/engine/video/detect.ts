/**
 * Video loop detection pipeline.
 *  1. Adaptive frame sampling (budget-limited) through a FrameSource.
 *  2. Per-sample visual fingerprints + Lucas–Kanade motion signatures.
 *  3. Self-similarity matrix (appearance + motion) and diagonal discovery.
 *  4. Full-frame-rate refinement: exact period (frames) by sequence matching, boundary search,
 *     verification checkpoints and motion-pattern comparison.
 *  5. Seam optimization: chooses the start frame with the best measured wrap continuity.
 */
import type {
  AnalysisSettings,
  FlowField,
  FrameFeatures,
  FrameSource,
  LoopCandidate,
  FpsSource,
  VideoSeam,
  SimilarityMetrics,
} from '../types';
import { computeFrameFeatures, frameDistance, similarityMetrics, averageMetrics, flowBetween, motionContinuity, videoSeamQuality, lumaF32 } from './features';
import { lucasKanade, flowSimilarity } from '../image/flow';
import { DenseMatrix, findDiagonalRuns, groupRuns, type RawCandidate } from '../discovery';

export interface VideoAnalysis {
  candidates: LoopCandidate[];
  sampleStep: number;
  sampleFps: number;
  samples: number;
  times: number[];
  motion: number[];
  brightness: number[];
  notes: string[];
}

type Progress = (stage: number, frac: number, detail?: string) => void;

let idCounter = 0;

/** Optional persistent store of computed fingerprints (IndexedDB in the browser) for resumable jobs. */
export interface FeatureStore {
  getMany(frameIndices: number[]): Promise<(FrameFeatures | undefined)[]>;
  putMany(features: FrameFeatures[]): Promise<void>;
}

class FrameCache {
  private map = new Map<number, FrameFeatures>();
  public fromStore = 0;
  constructor(
    private src: FrameSource,
    private store?: FeatureStore,
  ) {}
  async get(indices: number[]): Promise<FrameFeatures[]> {
    const fc = this.src.frameCount;
    const clamped = indices.map((i) => Math.max(0, Math.min(fc - 1, Math.round(i))));
    let missing = [...new Set(clamped.filter((i) => !this.map.has(i)))].sort((a, b) => a - b);
    if (this.store && missing.length) {
      const stored = await this.store.getMany(missing);
      stored.forEach((f, k) => {
        if (f) {
          this.map.set(missing[k], f);
          this.fromStore++;
        }
      });
      missing = missing.filter((i) => !this.map.has(i));
    }
    for (let k = 0; k < missing.length; k += 24) {
      const frames = await this.src.getFrames(missing.slice(k, k + 24));
      const computed = frames.map((f) => computeFrameFeatures(f));
      for (const f of computed) this.map.set(f.frameIndex, f);
      if (this.store) await this.store.putMany(computed);
    }
    return clamped.map((i) => this.map.get(i)!);
  }
  async one(i: number): Promise<FrameFeatures> {
    return (await this.get([i]))[0];
  }
}

export async function analyzeVideo(
  src: FrameSource,
  fpsSource: FpsSource,
  settings: AnalysisSettings,
  progress: Progress,
  shouldAbort: () => boolean,
  store?: FeatureStore,
): Promise<VideoAnalysis> {
  const notes: string[] = [];
  const cache = new FrameCache(src, store);
  const fps = src.fps;
  const F = src.frameCount;
  const step = Math.max(1, Math.ceil(F / settings.maxVideoSamples));
  const sampleFps = fps / step;
  const indices: number[] = [];
  for (let i = 0; i < F; i += step) indices.push(i);
  const N = indices.length;
  if (step > 1) notes.push(`Video sampled every ${step} frames (${sampleFps.toFixed(2)} samples/s) for discovery; refinement uses every frame.`);

  // ---- extraction + fingerprints ----
  const feats: FrameFeatures[] = [];
  const flows: (FlowField | null)[] = [];
  const CH = 24;
  let prevLuma: Float32Array | null = null;
  for (let k = 0; k < N; k += CH) {
    if (shouldAbort()) throw new Error('aborted');
    const chunk = indices.slice(k, k + CH);
    const chunkFeats = await cache.get(chunk);
    for (const f of chunkFeats) {
      const l = lumaF32(f);
      flows.push(prevLuma ? lucasKanade(prevLuma, l, 64) : null);
      prevLuma = l;
      feats.push(f);
    }
    progress(1, Math.min(1, (k + CH) / N), `Extracted ${Math.min(N, k + CH)}/${N} frames`);
  }
  progress(2, 1, 'Visual fingerprints ready');

  // ---- self-similarity matrix ----
  const D = new DenseMatrix(N);
  for (let i = 0; i < N; i++) {
    if ((i & 31) === 0) {
      if (shouldAbort()) throw new Error('aborted');
      progress(3, (i / N) * 0.6, 'Building frame similarity matrix');
    }
    const fi = feats[i];
    const mi = flows[i];
    for (let j = i + 1; j < N; j++) {
      let d = frameDistance(fi, feats[j]);
      const mj = flows[j];
      if (mi && mj && step <= 4) d = 0.9 * d + 0.1 * (1 - flowSimilarity(mi, mj));
      D.set(i, j, d);
    }
  }
  const sens = settings.sensitivity;
  const delta = Math.max(2, Math.round(0.5 * sampleFps));
  const minLag = Math.max(2, Math.ceil(settings.minLoopSeconds * sampleFps));
  const maxLag = settings.maxLoopSeconds > 0 ? Math.floor(settings.maxLoopSeconds * sampleFps) : N - 1;
  progress(3, 0.65, 'Searching diagonals for repetitions');
  const runs = findDiagonalRuns(
    D,
    {
      minLag,
      maxLag,
      minRun: Math.max(3, Math.ceil(settings.minLoopSeconds * sampleFps * 0.8)),
      maxGap: Math.max(1, Math.round(0.25 * sampleFps)),
      tauAbs: 0.06 + 0.1 * sens,
      rho: 0.35 + 0.3 * sens,
      deltas: [delta, 2 * delta, 4 * delta],
      minContrast: 0.03,
    },
    shouldAbort,
  );
  let raw = groupRuns(runs, N);
  raw.sort((a, b) => rawScore(b) - rawScore(a));
  raw = raw.slice(0, Math.max(settings.maxCandidates + 4, settings.maxCandidates * 2));
  progress(3, 1, `${raw.length} raw candidate(s)`);

  if (cache.fromStore) notes.push(`Resumed: ${cache.fromStore} frame fingerprints reused from the local cache.`);
  // ---- refinement ----
  const out: LoopCandidate[] = [];
  for (let k = 0; k < raw.length; k++) {
    if (shouldAbort()) throw new Error('aborted');
    progress(4, k / raw.length, `Sequence comparison ${k + 1}/${raw.length}`);
    const c = await refineVideoCandidate(src, cache, raw[k], step, fps, fpsSource, settings, D, progress, k, raw.length);
    if (c) out.push(c);
  }
  progress(7, 0.5, 'Removing redundant detections');
  out.sort((a, b) => b.score - a.score);
  const kept: LoopCandidate[] = [];
  for (const c of out) {
    const dup = kept.find(
      (k) =>
        k.kind === c.kind &&
        Math.abs(k.video!.periodFrames - c.video!.periodFrames) <= 1 &&
        Math.min(k.spanEnd, c.spanEnd) - Math.max(k.spanStart, c.spanStart) > 0.3 * (c.spanEnd - c.spanStart),
    );
    if (dup) {
      dup.relations.duplicatesMerged++;
      dup.spanStart = Math.min(dup.spanStart, c.spanStart);
      dup.spanEnd = Math.max(dup.spanEnd, c.spanEnd);
      continue;
    }
    kept.push(c);
  }
  return {
    candidates: kept.slice(0, settings.maxCandidates),
    sampleStep: step,
    sampleFps,
    samples: N,
    times: feats.map((f) => f.time),
    motion: flows.map((f) => (f ? f.meanMagnitude : 0)),
    brightness: feats.map((f) => f.brightness),
    notes,
  };
}

function rawScore(r: RawCandidate): number {
  const cover = r.spanEnd - r.spanStart;
  return (1 - Math.min(1, r.meanDist * 4)) * 0.6 + (1 - Math.min(1, r.meanRatio)) * 0.3 + Math.min(1, cover / 200) * 0.1;
}

async function seamAt(cache: FrameCache, start: number, periodFrames: number, frameCount: number): Promise<VideoSeam | null> {
  const last = start + periodFrames - 1;
  const next = start + periodFrames;
  if (next >= frameCount || start < 0) return null;
  const [fFirst, fLast, fNext] = await cache.get([start, last, next]);
  const sim = similarityMetrics(fNext, fFirst);
  const seamFlow = flowBetween(fLast, fFirst);
  const natFlow = flowBetween(fLast, fNext);
  const motion = motionContinuity(seamFlow, natFlow);
  return { similarityToNatural: sim, motion, quality: videoSeamQuality(sim, motion) };
}

async function seamForSegment(cache: FrameCache, start: number, end: number, frameCount: number): Promise<VideoSeam> {
  // wrap from frame end-1 to frame start; natural continuation is frame end (if present)
  const natural = Math.min(frameCount - 1, end);
  const [fFirst, fLast, fNext] = await cache.get([start, end - 1, natural]);
  const sim = similarityMetrics(fNext, fFirst);
  const motion = end < frameCount ? motionContinuity(flowBetween(fLast, fFirst), flowBetween(fLast, fNext)) : null;
  return { similarityToNatural: sim, motion, quality: videoSeamQuality(sim, motion) };
}

async function refineVideoCandidate(
  src: FrameSource,
  cache: FrameCache,
  rc: RawCandidate,
  step: number,
  fps: number,
  fpsSource: FpsSource,
  settings: AnalysisSettings,
  D: DenseMatrix,
  progress: Progress,
  k: number,
  total: number,
): Promise<LoopCandidate | null> {
  const F = src.frameCount;
  const tau = 0.06 + 0.1 * settings.sensitivity;
  const P0 = rc.period * step;
  const segLenF = rc.kind === 'periodic' ? P0 : rc.length * step;
  const s0 = Math.round(rc.start * step);
  // ---- exact period by sequence matching at full frame rate ----
  const W = Math.max(4, Math.min(12, Math.floor(segLenF / 2)));
  const anchor = Math.max(0, Math.round(s0 + Math.max(0, segLenF * 0.3 - W / 2)));
  const R = Math.min(Math.max(2, step + 2), Math.max(2, Math.floor(P0 / 3)));
  const A = await cache.get(Array.from({ length: W }, (_, m) => anchor + m));
  const bStart = Math.round(anchor + P0 - R);
  const B = await cache.get(Array.from({ length: W + 2 * R + 1 }, (_, m) => bStart + m));
  const costs: number[] = [];
  for (let off = 0; off <= 2 * R; off++) {
    let c = 0;
    for (let m = 0; m < W; m++) c += frameDistance(A[m], B[m + off]);
    costs.push(c / W);
  }
  let bestOff = 0;
  for (let o = 1; o < costs.length; o++) if (costs[o] < costs[bestOff]) bestOff = o;
  const bestCost = costs[bestOff];
  let second = Infinity;
  for (let o = 0; o < costs.length; o++) if (Math.abs(o - bestOff) >= 2) second = Math.min(second, costs[o]);
  const Pf = Math.round(bStart + bestOff - anchor);
  if (bestCost > tau * 1.3 || Pf < Math.max(2, settings.minLoopSeconds * fps * 0.8)) return null;
  // the best lag must be measurably better than other lags (rejects static / featureless scenes)
  if (Number.isFinite(second) && second - bestCost < 0.02) return null;
  const distinctiveness = Number.isFinite(second) ? second / Math.max(1e-4, bestCost) : 1;
  progress(5, k / total, 'Motion continuity analysis');

  // ---- boundary refinement: earliest frame f with f ~ f+Pf ----
  const matchTol = Math.max(tau, bestCost * 2.5);
  const matches = async (f: number, lag: number) => {
    if (f < 0 || f + lag >= F) return false;
    const [a, b] = await cache.get([f, f + lag]);
    return frameDistance(a, b) <= matchTol;
  };
  const lagForSeg = rc.kind === 'periodic' ? Pf : Math.round(rc.period * step + (Pf - P0));
  let startF = s0;
  {
    const lo = Math.max(0, s0 - step - 1);
    const hi = Math.min(F - 1, s0 + step + 1);
    let found = -1;
    for (let f = lo; f <= hi; f++) {
      if ((await matches(f, lagForSeg)) && (await matches(f + 1, lagForSeg))) {
        found = f;
        break;
      }
    }
    if (found >= 0) {
      startF = found;
      // walk further back while still matching (coarse grid may start late)
      while (startF > 0 && (await matches(startF - 1, lagForSeg))) startF--;
    }
  }
  progress(6, k / total, 'Boundary refinement');
  let endF: number; // exclusive end of one instance
  let spanEndF: number;
  if (rc.kind === 'periodic') {
    endF = startF + Pf;
    // span end: last frame f with f ~ f+Pf, searched near the coarse span end
    let last = Math.min(F - 1 - Pf, Math.round(rc.spanEnd * step - P0 + step + 1));
    const floor = Math.max(startF, last - 2 * step - 4);
    while (last > floor && !(await matches(last, Pf))) last--;
    spanEndF = Math.min(F, last + Pf + 1);
  } else {
    const e0 = Math.round((rc.start + rc.length) * step);
    let e = Math.min(F - 1 - lagForSeg, e0 + step + 1);
    const floor = Math.max(startF, e0 - step - 2);
    while (e > floor && !(await matches(e, lagForSeg))) e--;
    endF = e + 1;
    spanEndF = Math.min(F, Math.round(rc.occurrences[rc.occurrences.length - 1] * step) + (endF - startF));
  }
  if (endF - startF < settings.minLoopSeconds * fps * 0.8) return null;

  // ---- verification checkpoints & motion pattern comparison ----
  const lagV = rc.kind === 'periodic' ? Pf : lagForSeg;
  const checkpoints: number[] = [];
  if (rc.kind === 'periodic') {
    const usable = Math.max(1, spanEndF - lagV - startF - 2);
    for (const q of [0.1, 0.35, 0.6, 0.85]) checkpoints.push(Math.round(startF + q * usable));
  } else {
    const len = endF - startF;
    for (const q of [0.15, 0.5, 0.85]) checkpoints.push(Math.round(startF + q * (len - 2)));
  }
  const metrics: SimilarityMetrics[] = [];
  let verified = 0;
  let motionSim = 0;
  let motionN = 0;
  for (const f of checkpoints) {
    if (f + lagV + 1 >= F) continue;
    const [a, a1, b, b1] = await cache.get([f, f + 1, f + lagV, f + lagV + 1]);
    const d = frameDistance(a, b);
    if (d <= matchTol) verified++;
    metrics.push(similarityMetrics(a, b));
    const fa = flowBetween(a, a1);
    const fb = flowBetween(b, b1);
    motionSim += flowSimilarity(fa, fb);
    motionN++;
  }
  // segments occurring 3+ times: verify each extra occurrence against the first
  if (rc.kind === 'repeated-segment' && rc.occurrences.length > 2) {
    const mid = Math.round(startF + (endF - startF) / 2);
    for (let o = 2; o < rc.occurrences.length; o++) {
      const off = Math.round((rc.occurrences[o] - rc.occurrences[0]) * step);
      if (mid + off >= F) continue;
      const [a, b] = await cache.get([mid, mid + off]);
      if (frameDistance(a, b) <= matchTol) verified++;
      metrics.push(similarityMetrics(a, b));
      checkpoints.push(mid);
    }
  }
  const verifiedRatio = checkpoints.length ? verified / checkpoints.length : 0;
  if (verifiedRatio < 0.5) return null;
  const repeatSimilarity = averageMetrics(metrics);
  const motionSimilarity = motionN ? motionSim / motionN : 0;

  // ---- seam optimization ----
  progress(6, (k + 0.5) / total, 'Seam optimization');
  let seamDetected: VideoSeam;
  let bestStart = startF;
  let bestSeam: VideoSeam;
  if (rc.kind === 'periodic') {
    seamDetected = (await seamAt(cache, startF, Pf, F)) ?? (await seamForSegment(cache, startF, startF + Pf, F));
    bestSeam = seamDetected;
    // rank coarse samples in the first period by diagonal distance, test the best few at full rate
    const ranked: { i: number; d: number }[] = [];
    const lagS = Math.max(1, Math.round(Pf / step));
    const i0 = Math.ceil(startF / step);
    const i1 = Math.min(D.n - lagS - 1, Math.floor((startF + Pf - 1) / step));
    for (let i = i0; i <= i1; i++) ranked.push({ i, d: D.get(i, i + lagS) });
    ranked.sort((a, b) => a.d - b.d);
    const tried = new Set<number>([startF]);
    for (const r of ranked.slice(0, 3)) {
      for (let f = r.i * step - Math.floor(step / 2); f <= r.i * step + Math.floor(step / 2); f += Math.max(1, Math.floor(step / 2))) {
        if (f < startF || f >= startF + Pf || f + Pf + 1 >= F || tried.has(f)) continue;
        tried.add(f);
        const sm = await seamAt(cache, f, Pf, F);
        if (sm && sm.quality > bestSeam.quality + 0.005) {
          bestSeam = sm;
          bestStart = f;
        }
      }
    }
  } else {
    seamDetected = await seamForSegment(cache, startF, endF, F);
    bestSeam = seamDetected;
  }
  const bestEnd = rc.kind === 'periodic' ? bestStart + Pf : endF;
  const occurrences: number[] = [];
  if (rc.kind === 'periodic') {
    // a repetition counts when at least 90 % of it lies inside the measured span (the very last frames of a file often lack a partner)
    for (let f = startF; f + Pf * 0.9 <= spanEndF; f += Pf) occurrences.push(f / fps);
  } else {
    occurrences.push(startF / fps);
    for (let o = 1; o < rc.occurrences.length; o++) occurrences.push((startF + Math.round((rc.occurrences[o] - rc.occurrences[0]) * step) + (o === 1 ? lagForSeg - Math.round(rc.period * step) : 0)) / fps);
  }
  const score = Math.max(
    0,
    Math.min(
      1,
      0.3 * Math.max(0, repeatSimilarity.ssim) +
        0.15 * Math.max(0, repeatSimilarity.ncc) +
        0.2 * verifiedRatio +
        0.15 * bestSeam.quality +
        0.1 * motionSimilarity +
        0.1 * Math.min(1, (distinctiveness - 1) / 3),
    ),
  );
  return {
    id: `v${++idCounter}`,
    stream: 'video',
    kind: rc.kind,
    start: bestStart / fps,
    end: bestEnd / fps,
    duration: (bestEnd - bestStart) / fps,
    period: (rc.kind === 'periodic' ? Pf : lagForSeg) / fps,
    detected: { start: startF / fps, end: endF / fps },
    coarse: { start: (rc.start * step) / fps, end: ((rc.start + (rc.kind === 'periodic' ? rc.period : rc.length)) * step) / fps, period: (rc.period * step) / fps },
    occurrences,
    repetitions: rc.kind === 'periodic' ? (spanEndF - startF) / Pf : occurrences.length,
    spanStart: startF / fps,
    spanEnd: spanEndF / fps,
    score,
    video: {
      fps,
      fpsSource,
      startFrame: bestStart,
      endFrame: bestEnd,
      frameCount: bestEnd - bestStart,
      periodFrames: rc.kind === 'periodic' ? Pf : lagForSeg,
      repeatSimilarity,
      verifiedRatio,
      motionSimilarity,
      seam: bestSeam,
      seamAtDetected: seamDetected,
      periodDistinctiveness: distinctiveness,
    },
    relations: { nestedIn: [], overlaps: [], harmonicsMerged: rc.harmonicsMerged, duplicatesMerged: rc.duplicatesMerged },
    provenance: {
      start: 'measured',
      end: 'measured',
      period: 'measured',
      fps: fpsSource === 'assumed' ? 'estimated' : 'measured',
      timestamps: fpsSource === 'assumed' ? 'estimated' : 'measured',
      similarity: 'measured',
      motion: 'measured',
      seam: 'measured',
    },
  };
}

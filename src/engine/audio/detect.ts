/**
 * Audio loop detection.
 *
 * Stage A (discovery): Haitsma–Kalker sub-fingerprints are indexed by their 16-bit halves;
 *   every pair of identical keys votes for a time lag. Peaks in the lag histogram are
 *   repetition candidates (works for noise-like ambience such as rain, where spectral
 *   features alone are not distinctive, because an *exact* repetition reproduces the same
 *   bit pattern while different noise does not).
 * Stage B: per-lag bit-error-rate (BER) along the diagonal -> runs of repetition, with a
 *   distinctiveness check against neighbouring lags. A complementary log-mel self-similarity
 *   pass finds repetitions that are spectrally but not bit-exactly identical.
 * Stage C (refinement, full sample rate): normalized waveform cross-correlation around the
 *   coarse lag with parabolic sub-sample interpolation, boundary search by sample-level
 *   repetition error, and seam optimization (waveform/phase/amplitude continuity).
 */
import type { AudioCandidateDetail, AudioInput, AudioSeam, LoopCandidate, AnalysisSettings } from '../types';
import { popcount32 } from '../image/image';
import { extractAudioFeatures, resample, FP_RATE, FP_HOP, FEAT_DECIM, N_MEL, type AudioFeatures, rmsEnvelope } from './features';
import { DenseMatrix, findDiagonalRuns, groupRuns, type DiagRun, type RawCandidate } from '../discovery';
import { fft } from '../dsp/fft';

export interface AudioAnalysis {
  candidates: LoopCandidate[];
  features: AudioFeatures;
  envelope: Float32Array;
  envelopeRate: number;
  notes: string[];
}

const SILENCE_DB = -70;

function berAt(fp: Uint32Array, i: number, j: number): number {
  return popcount32((fp[i] ^ fp[j]) >>> 0) / 32;
}

/** Lag histogram from exact 16-bit half-fingerprint collisions. */
export function voteLags(f: AudioFeatures, minLag: number, maxLag: number): Float32Array {
  const votes = new Float32Array(f.nFp);
  const buckets = new Map<number, number[]>();
  for (let t = 1; t < f.nFp; t++) {
    if (f.fpEnergyDb[t] < SILENCE_DB) continue;
    const v = f.fp[t];
    for (const key of [(v >>> 16) | 0x10000, (v & 0xffff) | 0x20000]) {
      let b = buckets.get(key);
      if (!b) buckets.set(key, (b = []));
      b.push(t);
    }
  }
  const CAP = 400;
  for (const list of buckets.values()) {
    if (list.length < 2 || list.length > CAP) continue;
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        const lag = list[b] - list[a];
        if (lag >= minLag && lag <= maxLag) votes[lag] += 1;
      }
    }
  }
  return votes;
}

export function pickLagPeaks(votes: Float32Array, minLag: number, maxLag: number, maxPeaks: number): number[] {
  const sm = new Float32Array(votes.length);
  for (let i = 1; i < votes.length - 1; i++) sm[i] = votes[i - 1] + votes[i] + votes[i + 1];
  // Robust threshold: a few very strong loops must not mask weaker ones (median/MAD instead of mean/sd).
  const vals: number[] = [];
  let maxV = 0;
  for (let L = minLag; L <= Math.min(maxLag, sm.length - 2); L++) {
    vals.push(sm[L]);
    if (sm[L] > maxV) maxV = sm[L];
  }
  if (!vals.length) return [];
  vals.sort((a, b) => a - b);
  const med = vals[vals.length >> 1];
  const dev = vals.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const mad = dev[dev.length >> 1];
  const thr = Math.max(8, med + 8 * mad, 0.03 * maxV);
  const peaks: { L: number; v: number }[] = [];
  for (let L = Math.max(minLag, 2); L <= Math.min(maxLag, sm.length - 3); L++) {
    if (sm[L] >= thr && sm[L] >= sm[L - 1] && sm[L] > sm[L + 1] && sm[L] >= sm[L - 2] && sm[L] >= sm[L + 2]) peaks.push({ L, v: sm[L] });
  }
  peaks.sort((a, b) => b.v - a.v);
  return peaks.slice(0, maxPeaks).map((p) => p.L);
}

/** Runs of low BER along the diagonal of lag L (best of L-1..L+1 per block). */
export function berRuns(f: AudioFeatures, L: number, opts: { berMax: number; rho: number; delta: number; minRun: number; block: number }): DiagRun[] {
  const n = f.nFp;
  const B = opts.block;
  const step = Math.max(1, B >> 2);
  const runs: DiagRun[] = [];
  const blockBer = (lag: number, s: number): number => {
    let e = 0;
    let c = 0;
    for (let i = s; i < s + B && i + lag < n; i++) {
      if (i < 1 || i + lag < 1) continue;
      if (f.fpEnergyDb[i] < SILENCE_DB || f.fpEnergyDb[i + lag] < SILENCE_DB) continue;
      e += berAt(f.fp, i, i + lag);
      c++;
    }
    return c >= B * 0.5 ? e / c : 0.5;
  };
  let runStart = -1;
  let runEnd = -1;
  let sumB = 0;
  let sumR = 0;
  let cnt = 0;
  let lastGood = -1;
  const flush = () => {
    if (runStart >= 0 && runEnd - runStart + 1 >= opts.minRun) {
      runs.push({ lag: L, lagFine: L, start: runStart, end: runEnd, meanDist: sumB / cnt, meanRatio: sumR / cnt, matchedFraction: 1 });
    }
    runStart = -1;
    sumB = 0;
    sumR = 0;
    cnt = 0;
  };
  for (let s = 1; s + L + B <= n; s += step) {
    const b = Math.min(blockBer(L - 1, s), blockBer(L, s), blockBer(L + 1, s));
    let ok = b <= opts.berMax;
    let ratio = 1;
    if (ok) {
      let ref = 0;
      for (const d of [opts.delta, 2 * opts.delta]) {
        if (L - d > 0) ref = Math.max(ref, blockBer(L - d, s));
        if (s + L + d + B <= n) ref = Math.max(ref, blockBer(L + d, s));
      }
      ratio = ref > 0 ? b / ref : 1;
      ok = ratio <= opts.rho;
    }
    if (ok) {
      if (runStart < 0) runStart = s;
      runEnd = s + B - 1;
      lastGood = s;
      sumB += b;
      sumR += ratio;
      cnt++;
    } else if (runStart >= 0 && s - lastGood > B) {
      flush();
    }
  }
  flush();
  return runs;
}

// ---------------- full-rate refinement helpers ----------------

function windowNcc(x: Float32Array, a: number, b: number, w: number): number {
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < w; i++) {
    ma += x[a + i];
    mb += x[b + i];
  }
  ma /= w;
  mb /= w;
  for (let i = 0; i < w; i++) {
    const da = x[a + i] - ma;
    const db = x[b + i] - mb;
    sab += da * db;
    saa += da * da;
    sbb += db * db;
  }
  if (saa < 1e-12 || sbb < 1e-12) return saa < 1e-12 && sbb < 1e-12 ? 1 : 0;
  return sab / Math.sqrt(saa * sbb);
}

function rms(x: Float32Array, a: number, w: number): number {
  let s = 0;
  const e = Math.min(x.length, a + w);
  for (let i = Math.max(0, a); i < e; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, e - Math.max(0, a)));
}

/** Best lag in [lo, hi] maximizing NCC of x[a..a+w] vs x[a+lag..]; sub-sample via parabola. */
export function searchLag(x: Float32Array, a: number, w: number, lo: number, hi: number): { lag: number; ncc: number; second: number } {
  lo = Math.max(1, Math.floor(lo));
  hi = Math.min(Math.floor(hi), x.length - a - w - 1);
  if (hi < lo || a < 0) return { lag: lo, ncc: 0, second: 0 };
  // decimated coarse search for long ranges, then fine
  const vals = new Map<number, number>();
  const coarseStep = hi - lo > 4000 ? 4 : 1;
  let best = lo;
  let bestV = -2;
  const evalLag = (L: number) => {
    let v = vals.get(L);
    if (v === undefined) {
      v = windowNcc(x, a, a + L, w);
      vals.set(L, v);
    }
    return v;
  };
  for (let L = lo; L <= hi; L += coarseStep) {
    const v = evalLag(L);
    if (v > bestV) {
      bestV = v;
      best = L;
    }
  }
  if (coarseStep > 1) {
    for (let L = Math.max(lo, best - coarseStep); L <= Math.min(hi, best + coarseStep); L++) {
      const v = evalLag(L);
      if (v > bestV) {
        bestV = v;
        best = L;
      }
    }
  }
  let second = -1;
  for (const [L, v] of vals) if (Math.abs(L - best) > 8 && v > second) second = v;
  let lag = best;
  if (best > lo && best < hi) {
    const ym = evalLag(best - 1);
    const yp = evalLag(best + 1);
    const den = ym - 2 * bestV + yp;
    if (den < -1e-12) lag = best + Math.max(-0.5, Math.min(0.5, (0.5 * (ym - yp)) / den));
  }
  return { lag, ncc: bestV, second };
}

function dominantPhase(x: Float32Array, start: number, n: number): { bin: number; phase: number } {
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    re[i] = (x[start + i] ?? 0) * w;
  }
  fft(re, im);
  let bin = 1;
  let best = -1;
  for (let k = 1; k < n / 2; k++) {
    const p = re[k] * re[k] + im[k] * im[k];
    if (p > best) {
      best = p;
      bin = k;
    }
  }
  return { bin, phase: Math.atan2(im[bin], re[bin]) };
}

/** Measures how seamless wrapping from x[end-1] to x[start] is versus the natural x[end]. */
export function measureAudioSeam(x: Float32Array, sr: number, start: number, end: number): AudioSeam {
  const W = Math.min(256, Math.floor((end - start) / 4));
  const hasNatural = end + W < x.length;
  const nat = hasNatural ? end : start; // if no natural continuation, compare against the head itself
  // wrapped window: tail [end-W, end) + head [start, start+W)
  const len = 2 * W;
  const wrapped = new Float32Array(len);
  const natural = new Float32Array(len);
  for (let i = 0; i < W; i++) {
    wrapped[i] = x[end - W + i];
    natural[i] = x[end - W + i];
    wrapped[W + i] = x[start + i];
    natural[W + i] = x[nat + i] ?? 0;
  }
  const corr = windowNccArr(wrapped, natural);
  const amplitudeJump = Math.abs((x[start] ?? 0) - (x[nat] ?? 0));
  const naturalStep = Math.abs((x[nat] ?? 0) - (x[end - 1] ?? 0));
  const slopeMismatch = Math.abs((x[start + 1] - x[start]) - ((x[nat + 1] ?? 0) - (x[nat] ?? 0)));
  const fftN = 1024;
  let phaseDifference = 0;
  if (start + fftN < x.length && nat + fftN < x.length) {
    const a = dominantPhase(x, start, fftN);
    const re = new Float64Array(fftN);
    const im = new Float64Array(fftN);
    for (let i = 0; i < fftN; i++) re[i] = (x[nat + i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / fftN));
    fft(re, im);
    const pb = Math.atan2(im[a.bin], re[a.bin]);
    let d = a.phase - pb;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    phaseDifference = Math.abs(d);
  }
  const w25 = Math.max(16, Math.round(sr * 0.025));
  const head = rms(x, start, w25);
  const tail = rms(x, end - w25, w25);
  const rmsDiffDb = Math.abs(20 * Math.log10((head + 1e-9) / (tail + 1e-9)));
  const level = Math.max(1e-4, rms(x, end - W, 2 * W));
  const jumpScore = Math.max(0, 1 - amplitudeJump / (3 * level));
  const quality = Math.max(0, Math.min(1, 0.65 * Math.max(0, corr) + 0.2 * jumpScore + 0.15 * Math.max(0, 1 - rmsDiffDb / 6)));
  return { amplitudeJump, naturalStep, slopeMismatch, seamCorrelation: corr, phaseDifference, rmsDiffDb, quality };
}

function windowNccArr(a: Float32Array, b: Float32Array): number {
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < a.length; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= a.length;
  mb /= b.length;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < a.length; i++) {
    sab += (a[i] - ma) * (b[i] - mb);
    saa += (a[i] - ma) ** 2;
    sbb += (b[i] - mb) ** 2;
  }
  if (saa < 1e-12 || sbb < 1e-12) return saa < 1e-12 && sbb < 1e-12 ? 1 : 0;
  return sab / Math.sqrt(saa * sbb);
}

/** Smoothed per-sample repetition error relative to local level, used to locate boundaries. */
function repetitionMatches(x: Float32Array, t: number, P: number, w: number, tol: number): boolean {
  if (t < 0 || t + P + w >= x.length) return false;
  return windowNcc(x, t, t + P, w) >= tol;
}

function melCos(f: AudioFeatures, a: number, b: number): number {
  let s = 0;
  let na = 0;
  let nb = 0;
  let ma = 0;
  let mb = 0;
  for (let m = 0; m < N_MEL; m++) {
    ma += f.mel[a * N_MEL + m];
    mb += f.mel[b * N_MEL + m];
  }
  ma /= N_MEL;
  mb /= N_MEL;
  for (let m = 0; m < N_MEL; m++) {
    const va = f.mel[a * N_MEL + m] - ma;
    const vb = f.mel[b * N_MEL + m] - mb;
    s += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  if (na < 1e-9 || nb < 1e-9) return na < 1e-9 && nb < 1e-9 ? 1 : 0;
  return s / Math.sqrt(na * nb);
}

function melSsmRuns(f: AudioFeatures, settings: AnalysisSettings, minLagSec: number, maxLagSec: number): { runs: DiagRun[]; decim: number } {
  const budget = 2200;
  const decim = Math.max(1, Math.ceil(f.nFeat / budget));
  const n = Math.floor(f.nFeat / decim);
  if (n < 8) return { runs: [], decim };
  // averaged mel frames
  const avg = new Float32Array(n * N_MEL);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < decim; k++) for (let m = 0; m < N_MEL; m++) avg[i * N_MEL + m] += f.mel[(i * decim + k) * N_MEL + m] / decim;
  }
  const g: AudioFeatures = { ...f, mel: avg, nFeat: n };
  const D = new DenseMatrix(n);
  for (let i = 0; i < n; i++) {
    D.set(i, i, 0);
    for (let j = i + 1; j < n; j++) D.set(i, j, 1 - melCos(g, i, j));
  }
  const rate = f.featRate / decim;
  const delta = Math.max(2, Math.round(0.5 * rate));
  const runs = findDiagonalRuns(D, {
    minLag: Math.max(2, Math.ceil(minLagSec * rate)),
    maxLag: maxLagSec > 0 ? Math.floor(maxLagSec * rate) : n - 1,
    minRun: Math.max(4, Math.ceil(minLagSec * rate * 0.8)),
    maxGap: Math.max(1, Math.round(0.3 * rate)),
    tauAbs: 0.02 + 0.04 * settings.sensitivity,
    rho: 0.3 + 0.2 * settings.sensitivity,
    deltas: [delta, 2 * delta, 4 * delta],
    minContrast: 0.02,
  });
  return { runs, decim };
}

let idCounter = 0;

export function analyzeAudio(
  input: AudioInput,
  settings: AnalysisSettings,
  progress: (stage: number, frac: number, detail?: string) => void,
  shouldAbort: () => boolean,
): AudioAnalysis {
  const notes: string[] = [];
  const sr = input.sampleRate;
  const x = input.samples;
  const duration = x.length / sr;
  progress(2, 0, 'Resampling audio for fingerprinting');
  const x11 = resample(x, sr, FP_RATE);
  const features = extractAudioFeatures(x11, (fr) => progress(2, 0.1 + 0.9 * fr, 'Audio fingerprints & spectral features'), shouldAbort);
  const envRate = 20;
  const envelope = rmsEnvelope(x, sr, 1 / envRate);
  if (features.nFp < 32) {
    notes.push('Audio too short for loop analysis.');
    return { candidates: [], features, envelope, envelopeRate: envRate, notes };
  }
  const fpRate = features.fpRate;
  const minLagSec = Math.max(0.25, settings.minLoopSeconds);
  const maxLagSec = settings.maxLoopSeconds > 0 ? settings.maxLoopSeconds : duration;
  const minLag = Math.ceil(minLagSec * fpRate);
  const maxLag = Math.min(features.nFp - 8, Math.floor(maxLagSec * fpRate));

  progress(3, 0, 'Fingerprint lag voting');
  const votes = voteLags(features, minLag, maxLag);
  const peaks = pickLagPeaks(votes, minLag, maxLag, 40);
  const runs: DiagRun[] = [];
  const delta = Math.max(4, Math.round(0.5 * fpRate));
  const block = 32;
  const berMax = 0.25 + 0.1 * settings.sensitivity;
  peaks.forEach((L, k) => {
    progress(3, 0.2 + (0.5 * k) / Math.max(1, peaks.length), `Verifying lag ${(L / fpRate).toFixed(3)} s`);
    runs.push(
      ...berRuns(features, L, {
        berMax,
        rho: 0.75,
        delta,
        minRun: Math.max(block, Math.ceil(minLagSec * fpRate * 0.8)),
        block,
      }),
    );
  });
  // refine fractional lags by BER parabola
  for (const r of runs) {
    const c = (lag: number) => {
      let e = 0;
      let k = 0;
      for (let i = r.start; i <= r.end && i + lag < features.nFp; i += 2) {
        e += berAt(features.fp, i, i + lag);
        k++;
      }
      return k ? e / k : 0.5;
    };
    const c0 = c(r.lag);
    const cm = c(r.lag - 1);
    const cp = c(r.lag + 1);
    let best = r.lag;
    let bc = c0;
    if (cm < bc) {
      best = r.lag - 1;
      bc = cm;
    }
    if (cp < bc) {
      best = r.lag + 1;
      bc = cp;
    }
    r.lag = best;
    r.lagFine = best;
    r.meanDist = bc;
  }
  let raw = groupRuns(runs, features.nFp);
  // Spectral (mel) self-similarity for non-bit-exact repetitions
  progress(3, 0.75, 'Mel-spectral self-similarity');
  const mel = melSsmRuns(features, settings, minLagSec, maxLagSec);
  const scale = FEAT_DECIM * mel.decim;
  const melRaw = groupRuns(mel.runs, Math.floor(features.nFeat / mel.decim)).map((c) => ({
    ...c,
    start: c.start * scale,
    length: c.length * scale,
    period: c.period * scale,
    occurrences: c.occurrences.map((o) => o * scale),
    spanStart: c.spanStart * scale,
    spanEnd: c.spanEnd * scale + scale - 1,
    meanDist: 0.5, // no fingerprint BER for spectral-only matches; measured below
  }));
  for (const m of melRaw) {
    const dup = raw.some((r) => {
      const k = Math.max(1, Math.round(m.period / r.period));
      return Math.abs(m.period - k * r.period) <= Math.max(scale * 1.5, r.period * 0.03 * k) && Math.min(r.spanEnd, m.spanEnd) - Math.max(r.spanStart, m.spanStart) > 0;
    });
    if (!dup) raw.push(m);
  }
  raw.sort((a, b) => a.meanDist - b.meanDist || b.spanEnd - b.spanStart - (a.spanEnd - a.spanStart));
  raw = raw.slice(0, settings.maxCandidates * 2);

  // ---------------- refinement at full sample rate ----------------
  const out: LoopCandidate[] = [];
  const fpToSample = (FP_HOP * sr) / FP_RATE;
  raw.forEach((rc, idx) => {
    if (shouldAbort()) return;
    progress(6, idx / Math.max(1, raw.length), `Refining audio candidate ${idx + 1}/${raw.length}`);
    const c = refineAudioCandidate(x, sr, rc, fpToSample, features, settings);
    if (c) out.push(c);
  });
  // dedupe after refinement
  out.sort((a, b) => b.score - a.score);
  const kept: LoopCandidate[] = [];
  for (const c of out) {
    const dup = kept.find(
      (k) =>
        k.kind === c.kind &&
        Math.abs(k.period - c.period) <= Math.max(0.01, k.period * 0.01) &&
        Math.min(k.spanEnd, c.spanEnd) - Math.max(k.spanStart, c.spanStart) > 0.5 * (c.spanEnd - c.spanStart),
    );
    if (dup) {
      dup.relations.duplicatesMerged++;
      continue;
    }
    kept.push(c);
  }
  if (!peaks.length && !mel.runs.length) notes.push('No repeated audio fingerprints found.');
  return { candidates: kept.slice(0, settings.maxCandidates), features, envelope, envelopeRate: envRate, notes };
}

function refineAudioCandidate(
  x: Float32Array,
  sr: number,
  rc: RawCandidate,
  fpToSample: number,
  f: AudioFeatures,
  settings: AnalysisSettings,
): LoopCandidate | null {
  const P0 = rc.period * fpToSample;
  const segLen = rc.kind === 'periodic' ? P0 : rc.length * fpToSample;
  const coarseStart = Math.round(rc.start * fpToSample);
  const W = Math.round(Math.min(sr * 0.5, Math.max(sr * 0.05, segLen * 0.5)));
  const anchor = Math.round(Math.min(coarseStart + segLen * 0.3, coarseStart + Math.max(0, segLen - W)));
  const R = Math.round(fpToSample * 3 + 32);
  const s = searchLag(x, anchor, W, P0 - R, P0 + R);
  const P = s.lag;
  const Pint = Math.round(P);
  // Verification checkpoints along the repetition
  const spanStart = rc.spanStart * fpToSample;
  const spanEnd = Math.min(x.length - 1, (rc.spanEnd + 32) * fpToSample);
  const checkpoints: number[] = [];
  if (rc.kind === 'periodic') {
    for (const q of [0.15, 0.5, 0.85]) {
      const t = Math.round(spanStart + q * Math.max(0, spanEnd - spanStart - P - W));
      checkpoints.push(t);
    }
  } else {
    for (const q of [0.2, 0.5, 0.8]) checkpoints.push(Math.round(coarseStart + q * Math.max(0, segLen - W)));
  }
  const nccTol = Math.max(0.3, Math.min(0.9, s.ncc * 0.8));
  let verified = 0;
  let nccSum = 0;
  let gainSum = 0;
  let gainN = 0;
  for (const t of checkpoints) {
    if (t < 0 || t + Pint + W >= x.length) continue;
    // allow +-2 samples local re-peak (codec / resampling jitter)
    let v = -1;
    for (let d = -2; d <= 2; d++) v = Math.max(v, windowNcc(x, t, t + Pint + d, W));
    nccSum += v;
    if (v >= nccTol) verified++;
    const ra = rms(x, t, W);
    const rb = rms(x, t + Pint, W);
    if (ra > 1e-5 && rb > 1e-5) {
      gainSum += 20 * Math.log10(rb / ra);
      gainN++;
    }
  }
  const verifiedRatio = checkpoints.length ? verified / checkpoints.length : 0;
  const waveformNcc = Math.max(s.ncc, checkpoints.length ? nccSum / checkpoints.length : 0);
  // fingerprint BER along the main run
  let ber = 0;
  let bn = 0;
  const lagF = Math.round(P / fpToSample);
  const st = Math.max(1, Math.round(rc.start));
  const en = Math.min(f.nFp - lagF - 1, Math.round(rc.start + (rc.kind === 'periodic' ? rc.period : rc.length)));
  for (let i = st; i < en; i++) {
    ber += popcount32((f.fp[i] ^ f.fp[i + lagF]) >>> 0) / 32;
    bn++;
  }
  const fingerprintBer = bn ? ber / bn : 0.5;
  // spectral similarity (mel cosine) between repetitions
  const lagFeat = Math.round(P / fpToSample / FEAT_DECIM);
  let spec = 0;
  let sn = 0;
  const fs = Math.round(rc.start / FEAT_DECIM);
  const fe = Math.min(f.nFeat - lagFeat - 1, Math.round((rc.start + segLen / fpToSample) / FEAT_DECIM));
  for (let i = fs; i < fe; i++) {
    spec += melCos(f, i, i + lagFeat);
    sn++;
  }
  const spectralSimilarity = sn ? spec / sn : 0;
  const exact = waveformNcc >= 0.5;
  if (!exact && spectralSimilarity < 0.9 && fingerprintBer > 0.3) return null;
  if (verifiedRatio < 0.34 && fingerprintBer > 0.3) return null;

  // ---- boundary refinement (sample level) ----
  const bw = Math.max(64, Math.round(sr * 0.01));
  const tol = exact ? Math.max(0.3, Math.min(0.85, waveformNcc * 0.75)) : 0.2;
  let detStart = coarseStart;
  if (exact) {
    const searchFrom = Math.max(0, coarseStart - Math.round(fpToSample * 40));
    const searchTo = coarseStart + Math.round(fpToSample * 40);
    // coarse scan (step = bw/2) for the first matching window, then sample-level bisection
    let first = -1;
    for (let t = searchFrom; t <= searchTo; t += bw >> 1) {
      if (repetitionMatches(x, t, Pint, bw, tol) && repetitionMatches(x, t + bw, Pint, bw, tol)) {
        first = t;
        break;
      }
    }
    if (first >= 0) {
      let lo = Math.max(0, first - (bw >> 1));
      let hi = first;
      // find earliest t such that window starting at t matches (monotone near the boundary)
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (repetitionMatches(x, mid, Pint, bw, tol)) hi = mid;
        else lo = mid;
      }
      // the window match tolerates up to ~bw/2 of non-matching samples; tighten with per-sample error
      detStart = hi;
      const level = Math.max(1e-4, rms(x, hi, bw * 4));
      let k = hi;
      while (k > Math.max(0, hi - bw) && Math.abs(x[k - 1] - x[k - 1 + Pint]) < 0.35 * level) k--;
      if (hi - k < bw) detStart = k;
    }
    if (detStart < 64) detStart = 0;
  }
  let detEnd: number;
  let spanEndS = Math.round(rc.spanEnd * fpToSample);
  if (rc.kind === 'periodic') {
    detEnd = detStart + Pint;
    if (exact) {
      // extend span end to the last matching sample-window
      let t = Math.min(x.length - Pint - bw - 1, Math.round(spanEndS - P + fpToSample * 40));
      while (t > detStart && !repetitionMatches(x, t, Pint, bw, tol)) t -= bw;
      spanEndS = Math.min(x.length, t + bw + Pint);
    }
  } else {
    detEnd = Math.round(detStart + segLen);
    if (exact) {
      let t = Math.min(x.length - Pint - bw - 1, detStart + Math.round(segLen + fpToSample * 40));
      while (t > detStart && !repetitionMatches(x, t, Pint, bw, tol)) t -= bw >> 1;
      detEnd = Math.min(x.length, t + bw);
    }
    spanEndS = Math.round(rc.occurrences[rc.occurrences.length - 1] * fpToSample + (detEnd - detStart));
  }
  if (detEnd - detStart < settings.minLoopSeconds * sr * 0.8) return null;

  // ---- seam optimization (periodic loops): choose start within the first period ----
  const seamAtDetected = measureAudioSeam(x, sr, detStart, detEnd);
  let bestStart = detStart;
  let bestSeam = seamAtDetected;
  if (rc.kind === 'periodic') {
    const limit = Math.min(detStart + Pint, x.length - Pint - 2048);
    const step = Math.max(1, Math.floor((limit - detStart) / 300));
    let bestCost = 1 - seamAtDetected.seamCorrelation + seamAtDetected.amplitudeJump * 10;
    for (let t = detStart; t < limit; t += step) {
      const sm = measureAudioSeam(x, sr, t, t + Pint);
      const cost = 1 - sm.seamCorrelation + sm.amplitudeJump * 10;
      if (cost < bestCost - 1e-6) {
        bestCost = cost;
        bestStart = t;
        bestSeam = sm;
      }
    }
    // snap to the nearest rising zero crossing (+-2 ms) if it does not worsen the seam
    const zr = Math.round(sr * 0.002);
    let zc = -1;
    for (let d = 0; d <= zr && zc < 0; d++) {
      for (const t of [bestStart + d, bestStart - d]) {
        if (t > detStart && t < limit && x[t - 1] < 0 && x[t] >= 0) {
          zc = t;
          break;
        }
      }
    }
    if (zc >= 0) {
      const sm = measureAudioSeam(x, sr, zc, zc + Pint);
      if (1 - sm.seamCorrelation + sm.amplitudeJump * 10 <= bestCost + 0.01) {
        bestStart = zc;
        bestSeam = sm;
      }
    }
  }
  const bestEnd = rc.kind === 'periodic' ? bestStart + Pint : detEnd;
  const occurrences =
    rc.kind === 'periodic'
      ? (() => {
          const o: number[] = [];
          for (let t = detStart; t + P * 0.9 <= spanEndS; t += P) o.push(t / sr);
          return o.length ? o : [detStart / sr];
        })()
      : rc.occurrences.map((o, i) => (i === 0 ? detStart / sr : (detStart + (o - rc.occurrences[0]) * fpToSample) / sr));
  const detail: AudioCandidateDetail = {
    sampleRate: sr,
    startSample: bestStart,
    endSample: bestEnd,
    periodSamples: P,
    waveformNcc,
    spectralSimilarity,
    fingerprintBer,
    gainDifferenceDb: gainN ? gainSum / gainN : 0,
    verifiedRatio,
    seam: bestSeam,
    seamAtDetected,
  };
  const distinct = s.second > -1 ? Math.max(0, s.ncc - s.second) : 0;
  const score = Math.max(
    0,
    Math.min(
      1,
      0.3 * Math.max(0, waveformNcc) +
        0.2 * Math.max(0, 1 - fingerprintBer * 2) +
        0.15 * Math.max(0, spectralSimilarity) +
        0.15 * verifiedRatio +
        0.1 * bestSeam.quality +
        0.1 * Math.min(1, distinct * 2),
    ),
  );
  const spanS = detStart / sr;
  return {
    id: `a${++idCounter}`,
    stream: 'audio',
    kind: rc.kind,
    start: bestStart / sr,
    end: bestEnd / sr,
    duration: (bestEnd - bestStart) / sr,
    period: P / sr,
    detected: { start: detStart / sr, end: detEnd / sr },
    coarse: { start: (rc.start * fpToSample) / sr, end: ((rc.start + (rc.kind === 'periodic' ? rc.period : rc.length)) * fpToSample) / sr, period: (rc.period * fpToSample) / sr },
    occurrences,
    repetitions: rc.kind === 'periodic' ? Math.max(1, (spanEndS - detStart) / P) : occurrences.length,
    spanStart: spanS,
    spanEnd: Math.min(x.length, spanEndS) / sr,
    score,
    audio: detail,
    relations: { nestedIn: [], overlaps: [], harmonicsMerged: rc.harmonicsMerged, duplicatesMerged: rc.duplicatesMerged },
    provenance: {
      period: exact ? 'measured' : 'estimated',
      start: exact ? 'measured' : 'estimated',
      end: exact ? 'measured' : 'estimated',
      waveformNcc: 'measured',
      spectralSimilarity: 'measured',
      fingerprintBer: 'measured',
      seam: 'measured',
      repetitions: 'measured',
    },
  };
}

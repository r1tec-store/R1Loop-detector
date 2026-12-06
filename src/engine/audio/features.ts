/**
 * Deterministic audio feature extraction:
 *  - anti-aliased resampling (windowed-sinc FIR + linear interpolation)
 *  - STFT power spectra (Hann, radix-2 FFT)
 *  - Haitsma–Kalker 32-bit sub-fingerprints (sign of band-energy differences in time & frequency)
 *  - mel spectrogram (log), chroma, RMS, zero-crossing rate, spectral flux, spectral centroid
 */
import { powerSpectrum } from '../dsp/fft';

export const FP_RATE = 11025;
export const FP_FFT = 1024;
export const FP_HOP = 128;
/** Feature (mel/chroma) frames are computed every FEAT_DECIM fingerprint frames. */
export const FEAT_DECIM = 8;
export const N_MEL = 40;

/** Windowed-sinc low-pass FIR taps (Blackman window). cutoff in cycles/sample (0..0.5). */
function lowpassTaps(cutoff: number, taps: number): Float64Array {
  const h = new Float64Array(taps);
  const m = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const x = i - m;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1));
    h[i] = sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  return h;
}

export function resample(x: Float32Array, srIn: number, srOut: number): Float32Array {
  if (srIn === srOut) return x;
  let src = x;
  if (srOut < srIn) {
    const cutoff = (0.45 * srOut) / srIn;
    const taps = Math.min(255, Math.max(31, Math.round(8 / cutoff) | 1));
    const h = lowpassTaps(cutoff, taps);
    const m = (taps - 1) >> 1;
    const ratio = srIn / srOut;
    const outLen = Math.floor(x.length / ratio);
    const out = new Float32Array(outLen);
    // evaluate the FIR only at the needed output positions (polyphase-free but O(out*taps))
    for (let o = 0; o < outLen; o++) {
      const pos = o * ratio;
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      let a = 0;
      let b = 0;
      for (let k = 0; k < taps; k++) {
        const idx = i0 + k - m;
        if (idx >= 0 && idx < x.length) a += h[k] * x[idx];
        const idx2 = idx + 1;
        if (idx2 >= 0 && idx2 < x.length) b += h[k] * x[idx2];
      }
      out[o] = a + (b - a) * frac;
    }
    return out;
  }
  // upsampling: linear interpolation
  const ratio = srIn / srOut;
  const outLen = Math.floor(x.length / ratio);
  const out = new Float32Array(outLen);
  for (let o = 0; o < outLen; o++) {
    const pos = o * ratio;
    const i0 = Math.floor(pos);
    const f = pos - i0;
    out[o] = (src[i0] ?? 0) * (1 - f) + (src[i0 + 1] ?? src[i0] ?? 0) * f;
  }
  return out;
}

export interface AudioFeatures {
  /** Fingerprint frame rate (frames/s). */
  fpRate: number;
  /** Number of fingerprint frames. */
  nFp: number;
  /** 32-bit sub-fingerprints. */
  fp: Uint32Array;
  /** Per-fingerprint-frame log energy (dB) for silence gating. */
  fpEnergyDb: Float32Array;
  /** Mel feature frame rate. */
  featRate: number;
  nFeat: number;
  /** log-mel (nFeat x N_MEL). */
  mel: Float32Array;
  chroma: Float32Array;
  rms: Float32Array;
  zcr: Float32Array;
  flux: Float32Array;
  centroid: Float32Array;
}

function hzToMel(f: number): number {
  return 2595 * Math.log10(1 + f / 700);
}
function melToHz(m: number): number {
  return 700 * (10 ** (m / 2595) - 1);
}

function melFilterbank(nFft: number, sr: number, nMel: number): { lo: Int32Array; hi: Int32Array; w: Float32Array[] } {
  const bins = nFft / 2 + 1;
  const mMax = hzToMel(sr / 2);
  const pts: number[] = [];
  for (let i = 0; i < nMel + 2; i++) pts.push(melToHz((mMax * i) / (nMel + 1)));
  const lo = new Int32Array(nMel);
  const hi = new Int32Array(nMel);
  const w: Float32Array[] = [];
  for (let m = 0; m < nMel; m++) {
    const f0 = pts[m];
    const f1 = pts[m + 1];
    const f2 = pts[m + 2];
    const weights = new Float32Array(bins);
    let a = bins;
    let b = 0;
    for (let k = 0; k < bins; k++) {
      const f = (k * sr) / nFft;
      let v = 0;
      if (f > f0 && f <= f1) v = (f - f0) / (f1 - f0);
      else if (f > f1 && f < f2) v = (f2 - f) / (f2 - f1);
      if (v > 0) {
        weights[k] = v;
        a = Math.min(a, k);
        b = Math.max(b, k);
      }
    }
    lo[m] = a;
    hi[m] = b;
    w.push(weights);
  }
  return { lo, hi, w };
}

/** 33 logarithmically spaced bands 300..5000 Hz -> bin ranges (Haitsma–Kalker). */
function hkBands(nFft: number, sr: number): Int32Array {
  const edges = new Int32Array(34);
  const f0 = 300;
  const f1 = 5000;
  for (let i = 0; i <= 33; i++) {
    const f = f0 * (f1 / f0) ** (i / 33);
    edges[i] = Math.max(1, Math.min(nFft / 2, Math.round((f * nFft) / sr)));
  }
  for (let i = 1; i <= 33; i++) if (edges[i] <= edges[i - 1]) edges[i] = edges[i - 1] + 1;
  return edges;
}

export function extractAudioFeatures(x11k: Float32Array, onProgress?: (f: number) => void, shouldAbort?: () => boolean): AudioFeatures {
  const n = FP_FFT;
  const hop = FP_HOP;
  const nFp = Math.max(0, Math.floor((x11k.length - n) / hop) + 1);
  const fp = new Uint32Array(nFp);
  const fpEnergyDb = new Float32Array(nFp);
  const nFeat = Math.ceil(nFp / FEAT_DECIM);
  const mel = new Float32Array(nFeat * N_MEL);
  const chroma = new Float32Array(nFeat * 12);
  const rms = new Float32Array(nFeat);
  const zcr = new Float32Array(nFeat);
  const flux = new Float32Array(nFeat);
  const centroid = new Float32Array(nFeat);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const ps = new Float64Array(n / 2 + 1);
  const prevPs = new Float64Array(n / 2 + 1);
  const edges = hkBands(n, FP_RATE);
  const band = new Float64Array(33);
  const prevBand = new Float64Array(33);
  const fb = melFilterbank(n, FP_RATE, N_MEL);
  // chroma bin mapping
  const chromaBin = new Int8Array(n / 2 + 1).fill(-1);
  for (let k = 1; k <= n / 2; k++) {
    const f = (k * FP_RATE) / n;
    if (f < 55 || f > 5000) continue;
    const midi = 69 + 12 * Math.log2(f / 440);
    chromaBin[k] = ((Math.round(midi) % 12) + 12) % 12;
  }
  let hadPrevFeat = false;
  for (let t = 0; t < nFp; t++) {
    if (shouldAbort && (t & 4095) === 0 && shouldAbort()) throw new Error('aborted');
    const off = t * hop;
    powerSpectrum(x11k, off, n, re, im, ps);
    let e = 0;
    for (let b = 0; b < 33; b++) {
      let s = 0;
      for (let k = edges[b]; k < edges[b + 1]; k++) s += ps[k];
      band[b] = s;
      e += s;
    }
    fpEnergyDb[t] = 10 * Math.log10(e / n + 1e-12);
    if (t > 0) {
      let bits = 0;
      for (let m = 0; m < 32; m++) {
        const d = band[m] - band[m + 1] - (prevBand[m] - prevBand[m + 1]);
        if (d > 0) bits |= 1 << m;
      }
      fp[t] = bits >>> 0;
    }
    prevBand.set(band);

    if (t % FEAT_DECIM === 0) {
      const fi = t / FEAT_DECIM;
      for (let m = 0; m < N_MEL; m++) {
        let s = 0;
        const w = fb.w[m];
        for (let k = fb.lo[m]; k <= fb.hi[m]; k++) s += w[k] * ps[k];
        mel[fi * N_MEL + m] = Math.log10(s + 1e-10);
      }
      let tot = 0;
      let cen = 0;
      let fl = 0;
      for (let k = 1; k <= n / 2; k++) {
        tot += ps[k];
        cen += ps[k] * ((k * FP_RATE) / n);
        const c = chromaBin[k];
        if (c >= 0) chroma[fi * 12 + c] += ps[k];
        if (hadPrevFeat) {
          const d = Math.sqrt(ps[k]) - Math.sqrt(prevPs[k]);
          if (d > 0) fl += d;
        }
      }
      centroid[fi] = tot > 0 ? cen / tot : 0;
      flux[fi] = fl;
      let cs = 0;
      for (let c = 0; c < 12; c++) cs += chroma[fi * 12 + c];
      if (cs > 0) for (let c = 0; c < 12; c++) chroma[fi * 12 + c] /= cs;
      let sq = 0;
      let zc = 0;
      for (let i = 0; i < n; i++) {
        const v = x11k[off + i] ?? 0;
        sq += v * v;
        if (i > 0 && (v >= 0) !== ((x11k[off + i - 1] ?? 0) >= 0)) zc++;
      }
      rms[fi] = Math.sqrt(sq / n);
      zcr[fi] = zc / n;
      prevPs.set(ps);
      hadPrevFeat = true;
    }
    if (onProgress && (t & 2047) === 0) onProgress(t / nFp);
  }
  return {
    fpRate: FP_RATE / hop,
    nFp,
    fp,
    fpEnergyDb,
    featRate: FP_RATE / hop / FEAT_DECIM,
    nFeat,
    mel,
    chroma,
    rms,
    zcr,
    flux,
    centroid,
  };
}

/** RMS envelope for UI (window seconds). */
export function rmsEnvelope(x: Float32Array, sr: number, windowSec: number): Float32Array {
  const w = Math.max(1, Math.round(sr * windowSec));
  const n = Math.ceil(x.length / w);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    const a = i * w;
    const b = Math.min(x.length, a + w);
    for (let k = a; k < b; k++) s += x[k] * x[k];
    out[i] = Math.sqrt(s / Math.max(1, b - a));
  }
  return out;
}

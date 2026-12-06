import { describe, it, expect } from 'vitest';
import { fft, ifft } from '../src/engine/dsp/fft';
import { pHash, dHash, aHash, hamming64, ssim, resizeArea, normalizeVector, ncc, bhattacharyya, hsvHistogram } from '../src/engine/image/image';
import { lucasKanade } from '../src/engine/image/flow';
import { resample } from '../src/engine/audio/features';
import { searchLag, measureAudioSeam } from '../src/engine/audio/detect';
import { extractLoop, encodeWav, decodeWav16, repeatLoop } from '../src/engine/wav';
import { DenseMatrix, findDiagonalRuns, groupRuns } from '../src/engine/discovery';
import { suppressHarmonics } from '../src/engine/pipeline';
import type { LoopCandidate } from '../src/engine/types';

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

function texture(size: number, seed: number, dx = 0, dy = 0): Float32Array {
  // smooth deterministic texture sampled with an offset (sub-pixel shifts allowed)
  const out = new Float32Array(size * size);
  const r = rng(seed);
  const waves = Array.from({ length: 6 }, () => [r() * 0.4 + 0.05, r() * 0.4 + 0.05, r() * 6.28]);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let v = 0;
      for (const [fx, fy, ph] of waves) v += Math.sin((x - dx) * fx + (y - dy) * fy + ph);
      out[y * size + x] = 128 + 18 * v;
    }
  return out;
}

describe('FFT', () => {
  it('round-trips and matches a known spectrum', () => {
    const n = 256;
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < n; i++) re[i] = Math.cos((2 * Math.PI * 10 * i) / n);
    const orig = re.slice();
    fft(re, im);
    expect(Math.hypot(re[10], im[10])).toBeCloseTo(n / 2, 6);
    expect(Math.hypot(re[11], im[11])).toBeLessThan(1e-9);
    ifft(re, im);
    for (let i = 0; i < n; i++) expect(re[i]).toBeCloseTo(orig[i], 9);
  });
});

describe('image hashes & similarity', () => {
  const a = texture(32, 1);
  const b = texture(32, 2);
  it('identical images have zero hash distance and SSIM 1', () => {
    expect(hamming64(pHash(a), pHash(a))).toBe(0);
    expect(ssim(a, a, 32)).toBeCloseTo(1, 6);
  });
  it('different images are far apart', () => {
    expect(hamming64(pHash(a), pHash(b))).toBeGreaterThan(16);
    expect(hamming64(dHash(a, 32), dHash(b, 32))).toBeGreaterThan(10);
    expect(ssim(a, b, 32)).toBeLessThan(0.5);
  });
  it('hashes and NCC are robust to brightness/contrast changes', () => {
    const c = a.map((v) => v * 1.2 + 10);
    expect(hamming64(pHash(a), pHash(c))).toBeLessThanOrEqual(2);
    expect(hamming64(aHash(resizeArea(a, 32, 8)), aHash(resizeArea(c, 32, 8)))).toBeLessThanOrEqual(2);
    expect(ncc(normalizeVector(a).vec, normalizeVector(c).vec)).toBeGreaterThan(0.999);
  });
  it('histogram distance is 0 for identical and >0 for different colours', () => {
    const red = new Uint8ClampedArray(16 * 16 * 4).map((_, i) => (i % 4 === 0 ? 220 : i % 4 === 3 ? 255 : 20));
    const blue = new Uint8ClampedArray(16 * 16 * 4).map((_, i) => (i % 4 === 2 ? 220 : i % 4 === 3 ? 255 : 20));
    expect(bhattacharyya(hsvHistogram(red, 16, 1), hsvHistogram(red, 16, 1))).toBeCloseTo(0, 6);
    expect(bhattacharyya(hsvHistogram(red, 16, 1), hsvHistogram(blue, 16, 1))).toBeGreaterThan(0.9);
  });
});

describe('Lucas–Kanade optical flow', () => {
  it('recovers a known translation (sub-pixel)', () => {
    const A = texture(64, 7);
    const B = texture(64, 7, 1.7, -0.8); // content moved by (+1.7, -0.8)
    const f = lucasKanade(A, B, 64);
    expect(f.validRatio).toBeGreaterThan(0.6);
    expect(Math.abs(f.meanDx - 1.7)).toBeLessThan(0.05);
    expect(Math.abs(f.meanDy + 0.8)).toBeLessThan(0.05);
  });
  it('reports ~zero motion for identical frames', () => {
    const A = texture(64, 9);
    expect(lucasKanade(A, A, 64).meanMagnitude).toBeLessThan(0.02);
  });
});

describe('audio DSP', () => {
  it('resampler preserves a low tone and removes aliasing content', () => {
    const sr = 44100;
    const x = new Float32Array(sr);
    for (let i = 0; i < sr; i++) x[i] = Math.sin((2 * Math.PI * 440 * i) / sr) + 0.5 * Math.sin((2 * Math.PI * 9000 * i) / sr);
    const y = resample(x, sr, 11025);
    expect(y.length).toBe(11025);
    // energy of the 9 kHz component (above new Nyquist 5.5 kHz) must be removed: RMS ~ 0.707 (440 Hz only)
    let s = 0;
    for (let i = 500; i < y.length - 500; i++) s += y[i] * y[i];
    expect(Math.sqrt(s / (y.length - 1000))).toBeCloseTo(0.707, 1);
  });
  it('searchLag finds an exact repetition lag with sub-sample precision', () => {
    const r = rng(3);
    const base = new Float32Array(5000).map(() => r() * 2 - 1);
    const lag = 3217;
    const x = new Float32Array(20000);
    for (let i = 0; i < x.length; i++) x[i] = base[i % lag] ?? 0;
    const res = searchLag(x, 500, 1000, lag - 300, lag + 300);
    expect(Math.abs(res.lag - lag)).toBeLessThan(0.05);
    expect(res.ncc).toBeGreaterThan(0.999);
  });
  it('a perfect loop has a perfect seam; a random cut does not', () => {
    const sr = 8000;
    const P = 1000;
    const r = rng(5);
    const base = new Float32Array(P).map(() => r() * 2 - 1);
    const x = new Float32Array(P * 4).map((_, i) => base[i % P]);
    expect(measureAudioSeam(x, sr, 100, 100 + P).seamCorrelation).toBeGreaterThan(0.999);
    expect(measureAudioSeam(x, sr, 100, 100 + P - 137).seamCorrelation).toBeLessThan(0.6);
  });
});

describe('WAV / loop extraction', () => {
  it('extracts exact length, crossfade keeps length and continuity', () => {
    const x = new Float32Array(1000).map((_, i) => Math.sin(i / 7));
    const [l] = extractLoop([x], 100, 600, 0);
    expect(l.length).toBe(500);
    expect(l[0]).toBeCloseTo(x[100], 6);
    const [c] = extractLoop([x], 100, 600, 50);
    expect(c.length).toBe(500);
    // start of crossfaded loop ~ natural continuation after end (x[600])
    expect(Math.abs(c[0] - x[600])).toBeLessThan(0.05);
    expect(repeatLoop([l], 3)[0].length).toBe(1500);
  });
  it('encodes and decodes 16-bit WAV', () => {
    const ch = [new Float32Array([0, 0.5, -0.5, 0.999]), new Float32Array([0.1, -0.1, 0.25, -1])];
    const d = decodeWav16(encodeWav(ch, 22050));
    expect(d.sampleRate).toBe(22050);
    expect(d.channels.length).toBe(2);
    d.channels.forEach((c, k) => c.forEach((v, i) => expect(v).toBeCloseTo(ch[k][i], 3)));
  });
});

describe('discovery', () => {
  it('finds a periodic diagonal and rejects uniform (static) content', () => {
    const n = 60;
    const P = 15;
    const r = rng(11);
    // same phase within the period = near-identical (codec noise); otherwise clearly different
    const D = new DenseMatrix(n);
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) D.set(i, j, i % P === j % P ? 0.004 + 0.004 * r() : 0.15 + 0.2 * r());
    const runs = findDiagonalRuns(D, { minLag: 3, maxLag: 50, minRun: 4, maxGap: 1, tauAbs: 0.1, rho: 0.5, deltas: [2, 4], minContrast: 0.02 });
    const groups = groupRuns(runs, n).filter((g) => g.kind === 'periodic');
    expect(groups.length).toBeGreaterThan(0);
    expect(Math.round(groups[0].period)).toBe(P);
    const S = new DenseMatrix(n);
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) S.set(i, j, 0.004 + 0.001 * r());
    expect(findDiagonalRuns(S, { minLag: 3, maxLag: 50, minRun: 4, maxGap: 1, tauAbs: 0.1, rho: 0.5, deltas: [2, 4], minContrast: 0.02 }).length).toBe(0);
  });
  it('suppresses harmonics of a periodic loop', () => {
    const mk = (id: string, period: number): LoopCandidate =>
      ({ id, stream: 'audio', kind: 'periodic', period, spanStart: 0, spanEnd: 20, score: 0.9, relations: { nestedIn: [], overlaps: [], harmonicsMerged: 0, duplicatesMerged: 0 } }) as unknown as LoopCandidate;
    const out = suppressHarmonics([mk('a', 2), mk('b', 4), mk('c', 6), mk('d', 3.1)]);
    expect(out.map((c) => c.id).sort()).toEqual(['a', 'd']);
  });
});

/**
 * Deterministic image analysis primitives: luma conversion, area resampling,
 * normalization, perceptual hashes (pHash / dHash / aHash), HSV histograms,
 * Sobel edge/texture descriptors and SSIM.
 */
import type { Bits64 } from '../types';

/** RGBA (size x size) -> luma (BT.601) Float32Array. */
export function rgbaToLuma(rgba: ArrayLike<number>, size: number): Float32Array {
  const n = size * size;
  const out = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    out[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  }
  return out;
}

/** Area (box) downsampling of a square single-channel image from `s` to `t` (t <= s). */
export function resizeArea(src: ArrayLike<number>, s: number, t: number): Float32Array {
  const out = new Float32Array(t * t);
  if (s === t) {
    for (let i = 0; i < s * s; i++) out[i] = src[i];
    return out;
  }
  const scale = s / t;
  for (let ty = 0; ty < t; ty++) {
    const y0 = ty * scale;
    const y1 = y0 + scale;
    for (let tx = 0; tx < t; tx++) {
      const x0 = tx * scale;
      const x1 = x0 + scale;
      let sum = 0;
      let wsum = 0;
      for (let y = Math.floor(y0); y < Math.ceil(y1) && y < s; y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        if (wy <= 0) continue;
        for (let x = Math.floor(x0); x < Math.ceil(x1) && x < s; x++) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          if (wx <= 0) continue;
          const w = wx * wy;
          sum += src[y * s + x] * w;
          wsum += w;
        }
      }
      out[ty * t + tx] = wsum > 0 ? sum / wsum : 0;
    }
  }
  return out;
}

/** Area resampling for a non-square target (used by dHash 9x8). */
export function resizeAreaRect(src: ArrayLike<number>, s: number, tw: number, th: number): Float32Array {
  const out = new Float32Array(tw * th);
  const sx = s / tw;
  const sy = s / th;
  for (let ty = 0; ty < th; ty++) {
    const y0 = ty * sy;
    const y1 = y0 + sy;
    for (let tx = 0; tx < tw; tx++) {
      const x0 = tx * sx;
      const x1 = x0 + sx;
      let sum = 0;
      let wsum = 0;
      for (let y = Math.floor(y0); y < Math.ceil(y1) && y < s; y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        if (wy <= 0) continue;
        for (let x = Math.floor(x0); x < Math.ceil(x1) && x < s; x++) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          if (wx <= 0) continue;
          sum += src[y * s + x] * wx * wy;
          wsum += wx * wy;
        }
      }
      out[ty * tw + tx] = wsum > 0 ? sum / wsum : 0;
    }
  }
  return out;
}

/** Zero-mean, unit-L2-norm copy. Returns [normalized, mean, std]. Flat images become all-zero. */
export function normalizeVector(v: ArrayLike<number>): { vec: Float32Array; mean: number; std: number } {
  const n = v.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += v[i];
  mean /= n;
  let ss = 0;
  for (let i = 0; i < n; i++) ss += (v[i] - mean) * (v[i] - mean);
  const std = Math.sqrt(ss / n);
  const norm = Math.sqrt(ss);
  const vec = new Float32Array(n);
  if (norm > 1e-6) for (let i = 0; i < n; i++) vec[i] = (v[i] - mean) / norm;
  return { vec, mean, std };
}

/** Dot product (== NCC for normalized vectors). Flat-vs-flat returns 1, flat-vs-textured 0. */
export function ncc(a: Float32Array, b: Float32Array): number {
  let s = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na < 1e-9 && nb < 1e-9) return 1;
  if (na < 1e-9 || nb < 1e-9) return 0;
  return s;
}

// ---------- DCT for pHash ----------
const dctCache = new Map<number, Float64Array>();
function dctMatrix(n: number): Float64Array {
  let m = dctCache.get(n);
  if (m) return m;
  m = new Float64Array(n * n);
  for (let k = 0; k < n; k++) {
    const c = k === 0 ? Math.sqrt(1 / n) : Math.sqrt(2 / n);
    for (let i = 0; i < n; i++) m[k * n + i] = c * Math.cos(((2 * i + 1) * k * Math.PI) / (2 * n));
  }
  dctCache.set(n, m);
  return m;
}

/** Low-frequency 2D DCT block (kxk) of an n x n image. */
export function dct2LowFreq(img: ArrayLike<number>, n: number, k: number): Float64Array {
  const m = dctMatrix(n);
  // rows: tmp[u][x] = sum_y M[u][y] * img[y][x]
  const tmp = new Float64Array(k * n);
  for (let u = 0; u < k; u++) {
    for (let x = 0; x < n; x++) {
      let s = 0;
      for (let y = 0; y < n; y++) s += m[u * n + y] * img[y * n + x];
      tmp[u * n + x] = s;
    }
  }
  const out = new Float64Array(k * k);
  for (let u = 0; u < k; u++) {
    for (let v = 0; v < k; v++) {
      let s = 0;
      for (let x = 0; x < n; x++) s += tmp[u * n + x] * m[v * n + x];
      out[u * k + v] = s;
    }
  }
  return out;
}

function bitsFromBools(bools: boolean[]): Bits64 {
  let hi = 0;
  let lo = 0;
  for (let i = 0; i < 32; i++) if (bools[i]) hi |= 1 << i;
  for (let i = 0; i < 32; i++) if (bools[32 + i]) lo |= 1 << i;
  return { hi: hi >>> 0, lo: lo >>> 0 };
}

/** Perceptual hash: 32x32 luma -> DCT -> 8x8 low freq vs median (DC excluded from median). */
export function pHash(luma32: ArrayLike<number>): Bits64 {
  const d = dct2LowFreq(luma32, 32, 8);
  const vals = Array.from(d).slice(1).sort((a, b) => a - b);
  const median = (vals[31] + vals[32]) / 2;
  const bools: boolean[] = [];
  for (let i = 0; i < 64; i++) bools.push(i === 0 ? false : d[i] > median);
  return bitsFromBools(bools);
}

/** Difference hash: 9x8 luma, compare horizontal neighbours. */
export function dHash(luma: ArrayLike<number>, size: number): Bits64 {
  const r = resizeAreaRect(luma, size, 9, 8);
  const bools: boolean[] = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bools.push(r[y * 9 + x] > r[y * 9 + x + 1]);
  return bitsFromBools(bools);
}

/** Average hash: 8x8 luma vs mean. */
export function aHash(luma8: ArrayLike<number>): Bits64 {
  let mean = 0;
  for (let i = 0; i < 64; i++) mean += luma8[i];
  mean /= 64;
  const bools: boolean[] = [];
  for (let i = 0; i < 64; i++) bools.push(luma8[i] > mean);
  return bitsFromBools(bools);
}

export function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return (Math.imul(x, 0x01010101) >>> 24) & 0xff;
}

export function hamming64(a: Bits64, b: Bits64): number {
  return popcount32((a.hi ^ b.hi) >>> 0) + popcount32((a.lo ^ b.lo) >>> 0);
}

/** HSV histogram (16 hue x 4 sat x 4 val), L1 normalized, over an RGBA image (strided sampling). */
export function hsvHistogram(rgba: ArrayLike<number>, size: number, step = 2): Float32Array {
  const hist = new Float32Array(256);
  let count = 0;
  for (let y = 0; y < size; y += step) {
    for (let x = 0; x < size; x += step) {
      const p = (y * size + x) * 4;
      const r = rgba[p] / 255;
      const g = rgba[p + 1] / 255;
      const b = rgba[p + 2] / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      let h = 0;
      if (d > 1e-6) {
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h /= 6;
        if (h < 0) h += 1;
      }
      const s = max > 1e-6 ? d / max : 0;
      const hb = Math.min(15, Math.floor(h * 16));
      const sb = Math.min(3, Math.floor(s * 4));
      const vb = Math.min(3, Math.floor(max * 4));
      hist[hb * 16 + sb * 4 + vb] += 1;
      count++;
    }
  }
  for (let i = 0; i < 256; i++) hist[i] /= count;
  return hist;
}

/** Bhattacharyya distance between L1-normalized histograms, in [0, 1]. */
export function bhattacharyya(a: Float32Array, b: Float32Array): number {
  let bc = 0;
  for (let i = 0; i < a.length; i++) bc += Math.sqrt(a[i] * b[i]);
  return Math.sqrt(Math.max(0, 1 - bc));
}

export function l1Half(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / 2;
}

/** Sobel gradient orientation histogram (8 bins over [0, pi)) and edge density. */
export function sobelDescriptor(luma: Float32Array, size: number): { hist: Float32Array; density: number } {
  const hist = new Float32Array(8);
  let total = 0;
  let strong = 0;
  let count = 0;
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const i = y * size + x;
      const gx =
        -luma[i - size - 1] - 2 * luma[i - 1] - luma[i + size - 1] + luma[i - size + 1] + 2 * luma[i + 1] + luma[i + size + 1];
      const gy =
        -luma[i - size - 1] - 2 * luma[i - size] - luma[i - size + 1] + luma[i + size - 1] + 2 * luma[i + size] + luma[i + size + 1];
      const mag = Math.sqrt(gx * gx + gy * gy);
      let ang = Math.atan2(gy, gx);
      if (ang < 0) ang += Math.PI;
      const bin = Math.min(7, Math.floor((ang / Math.PI) * 8));
      hist[bin] += mag;
      total += mag;
      if (mag > 64) strong++;
      count++;
    }
  }
  if (total > 0) for (let i = 0; i < 8; i++) hist[i] /= total;
  return { hist, density: strong / count };
}

/** Mean SSIM over 8x8 windows (stride 4) of two single-channel images in [0,255]. */
export function ssim(a: ArrayLike<number>, b: ArrayLike<number>, size: number): number {
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  const win = 8;
  const stride = 4;
  let total = 0;
  let n = 0;
  for (let y = 0; y + win <= size; y += stride) {
    for (let x = 0; x + win <= size; x += stride) {
      let ma = 0;
      let mb = 0;
      for (let j = 0; j < win; j++) {
        for (let i = 0; i < win; i++) {
          const k = (y + j) * size + x + i;
          ma += a[k];
          mb += b[k];
        }
      }
      const N = win * win;
      ma /= N;
      mb /= N;
      let va = 0;
      let vb = 0;
      let cov = 0;
      for (let j = 0; j < win; j++) {
        for (let i = 0; i < win; i++) {
          const k = (y + j) * size + x + i;
          const da = a[k] - ma;
          const db = b[k] - mb;
          va += da * da;
          vb += db * db;
          cov += da * db;
        }
      }
      va /= N - 1;
      vb /= N - 1;
      cov /= N - 1;
      total += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
      n++;
    }
  }
  return n ? total / n : 1;
}

/** Downsample RGBA (size x size) to a small packed RGB image (t x t x 3). */
export function rgbaToSmallRgb(rgba: ArrayLike<number>, size: number, t: number): Uint8Array {
  const out = new Uint8Array(t * t * 3);
  const chan = new Float32Array(size * size);
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < size * size; i++) chan[i] = rgba[i * 4 + c];
    const r = resizeArea(chan, size, t);
    for (let i = 0; i < t * t; i++) out[i * 3 + c] = Math.round(r[i]);
  }
  return out;
}

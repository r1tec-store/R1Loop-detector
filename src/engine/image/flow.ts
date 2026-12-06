/**
 * Pyramidal Lucas–Kanade optical flow (Bouguet's formulation) on a regular point grid,
 * implemented from scratch. Produces a semi-dense motion field used for motion
 * signatures (magnitude / direction / consistency) and seam motion continuity.
 */
import type { FlowField } from '../types';

interface Level {
  size: number;
  img: Float32Array;
  ix: Float32Array;
  iy: Float32Array;
}

/** Gaussian (binomial 1-4-6-4-1) blur then 2x decimation — an anti-aliased pyramid level. */
function downsample2(img: Float32Array, size: number): Float32Array {
  const k = [1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16];
  const tmp = new Float32Array(size * size);
  const clamp = (v: number) => (v < 0 ? 0 : v >= size ? size - 1 : v);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let s = 0;
      for (let i = -2; i <= 2; i++) s += k[i + 2] * img[y * size + clamp(x + i)];
      tmp[y * size + x] = s;
    }
  const t = size >> 1;
  const out = new Float32Array(t * t);
  for (let y = 0; y < t; y++)
    for (let x = 0; x < t; x++) {
      let s = 0;
      for (let i = -2; i <= 2; i++) s += k[i + 2] * tmp[clamp(2 * y + i) * size + 2 * x];
      out[y * t + x] = s;
    }
  return out;
}

function gradients(img: Float32Array, size: number): { ix: Float32Array; iy: Float32Array } {
  const ix = new Float32Array(size * size);
  const iy = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xm = x > 0 ? x - 1 : x;
      const xp = x < size - 1 ? x + 1 : x;
      const ym = y > 0 ? y - 1 : y;
      const yp = y < size - 1 ? y + 1 : y;
      ix[y * size + x] = (img[y * size + xp] - img[y * size + xm]) / (xp - xm || 1);
      iy[y * size + x] = (img[yp * size + x] - img[ym * size + x]) / (yp - ym || 1);
    }
  }
  return { ix, iy };
}

export function buildPyramid(img: Float32Array, size: number, levels: number): Level[] {
  const out: Level[] = [];
  let cur = img;
  let s = size;
  for (let l = 0; l < levels; l++) {
    const g = gradients(cur, s);
    out.push({ size: s, img: cur, ix: g.ix, iy: g.iy });
    if (l < levels - 1) {
      cur = downsample2(cur, s);
      s >>= 1;
    }
  }
  return out;
}

function bilinear(img: Float32Array, size: number, x: number, y: number): number {
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (x > size - 1.001) x = size - 1.001;
  if (y > size - 1.001) y = size - 1.001;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const i = y0 * size + x0;
  return (
    img[i] * (1 - fx) * (1 - fy) + img[i + 1] * fx * (1 - fy) + img[i + size] * (1 - fx) * fy + img[i + size + 1] * fx * fy
  );
}

export interface LkOptions {
  grid: number;
  levels: number;
  radius: number;
  iterations: number;
}

const DEFAULT_LK: LkOptions = { grid: 8, levels: 3, radius: 4, iterations: 8 };

/** Computes flow from image A to image B (both size x size luma, 0..255). */
export function lucasKanade(
  a: Float32Array,
  b: Float32Array,
  size: number,
  opts: Partial<LkOptions> = {},
  pyrA?: Level[],
  pyrB?: Level[],
): FlowField {
  const o = { ...DEFAULT_LK, ...opts };
  const PA = pyrA ?? buildPyramid(a, size, o.levels);
  const PB = pyrB ?? buildPyramid(b, size, o.levels);
  const G = o.grid;
  const vectors = new Float32Array(G * G * 2);
  const dirHist = new Float32Array(8);
  let valid = 0;
  let sumMag = 0;
  let sumDx = 0;
  let sumDy = 0;
  const r = o.radius;
  for (let gy = 0; gy < G; gy++) {
    for (let gx = 0; gx < G; gx++) {
      // keep points one window away from the border
      const m = r + 2;
      const px = m + ((gx + 0.5) * (size - 2 * m)) / G;
      const py = m + ((gy + 0.5) * (size - 2 * m)) / G;
      let flowX = 0;
      let flowY = 0;
      let ok = true;
      for (let l = o.levels - 1; l >= 0; l--) {
        const L = PA[l];
        const LB = PB[l];
        const sc = 1 / (1 << l);
        const cx = px * sc;
        const cy = py * sc;
        let gxx = 0;
        let gxy = 0;
        let gyy = 0;
        const lim = L.size - 1;
        const inside = (x: number, y: number) => x >= 0 && y >= 0 && x <= lim && y <= lim;
        for (let wy = -r; wy <= r; wy++) {
          for (let wx = -r; wx <= r; wx++) {
            if (!inside(cx + wx, cy + wy)) continue;
            const ix = bilinear(L.ix, L.size, cx + wx, cy + wy);
            const iy = bilinear(L.iy, L.size, cx + wx, cy + wy);
            gxx += ix * ix;
            gxy += ix * iy;
            gyy += iy * iy;
          }
        }
        const det = gxx * gyy - gxy * gxy;
        const tr = gxx + gyy;
        const minEig = (tr - Math.sqrt(Math.max(0, tr * tr - 4 * det))) / 2;
        const N = (2 * r + 1) ** 2;
        if (det < 1e-6 || minEig / N < 0.05) {
          if (l === 0) ok = false;
          flowX *= l > 0 ? 2 : 1;
          flowY *= l > 0 ? 2 : 1;
          continue;
        }
        let dx = 0;
        let dy = 0;
        for (let it = 0; it < o.iterations; it++) {
          let bx = 0;
          let by = 0;
          for (let wy = -r; wy <= r; wy++) {
            for (let wx = -r; wx <= r; wx++) {
              if (!inside(cx + wx, cy + wy) || !inside(cx + wx + flowX + dx, cy + wy + flowY + dy)) continue;
              const ia = bilinear(L.img, L.size, cx + wx, cy + wy);
              const ib = bilinear(LB.img, LB.size, cx + wx + flowX + dx, cy + wy + flowY + dy);
              const diff = ia - ib;
              bx += diff * bilinear(L.ix, L.size, cx + wx, cy + wy);
              by += diff * bilinear(L.iy, L.size, cx + wx, cy + wy);
            }
          }
          const sx = (gyy * bx - gxy * by) / det;
          const sy = (gxx * by - gxy * bx) / det;
          dx += sx;
          dy += sy;
          if (sx * sx + sy * sy < 1e-4) break;
        }
        flowX += dx;
        flowY += dy;
        if (l > 0) {
          flowX *= 2;
          flowY *= 2;
        }
      }
      const k = (gy * G + gx) * 2;
      if (!ok || !Number.isFinite(flowX) || !Number.isFinite(flowY) || Math.abs(flowX) > size / 2 || Math.abs(flowY) > size / 2) {
        vectors[k] = 0;
        vectors[k + 1] = 0;
        continue;
      }
      vectors[k] = flowX;
      vectors[k + 1] = flowY;
      const mag = Math.hypot(flowX, flowY);
      sumMag += mag;
      sumDx += flowX;
      sumDy += flowY;
      let ang = Math.atan2(flowY, flowX);
      if (ang < 0) ang += 2 * Math.PI;
      dirHist[Math.min(7, Math.floor((ang / (2 * Math.PI)) * 8))] += mag;
      valid++;
    }
  }
  const total = dirHist.reduce((s, v) => s + v, 0);
  if (total > 0) for (let i = 0; i < 8; i++) dirHist[i] /= total;
  return {
    grid: G,
    vectors,
    meanMagnitude: valid ? sumMag / valid : 0,
    meanDx: valid ? sumDx / valid : 0,
    meanDy: valid ? sumDy / valid : 0,
    dirHist,
    validRatio: valid / (G * G),
  };
}

/** Mean endpoint error between two flow fields of the same grid. */
export function flowEndpointError(a: FlowField, b: FlowField): number {
  let s = 0;
  const n = a.vectors.length / 2;
  for (let i = 0; i < n; i++) s += Math.hypot(a.vectors[2 * i] - b.vectors[2 * i], a.vectors[2 * i + 1] - b.vectors[2 * i + 1]);
  return s / n;
}

/** Motion-field similarity in [0, 1]: 1 - normalized endpoint error. */
export function flowSimilarity(a: FlowField, b: FlowField): number {
  const epe = flowEndpointError(a, b);
  const scale = Math.max(0.25, (a.meanMagnitude + b.meanMagnitude) / 2);
  return Math.max(0, 1 - epe / (2 * scale));
}

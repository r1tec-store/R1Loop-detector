/**
 * Loop Discovery Engine — stream-agnostic.
 *
 * Works on a self-similarity (distance) matrix D over a sequence of feature frames.
 * A repetition of content with lag L appears as a run of low values on the diagonal
 * D(i, i+L). A match must be both absolutely close (<= tauAbs) and *distinctive*:
 * clearly closer than the same frame compared at neighbouring lags (L +- delta).
 * Static or uniformly self-similar content therefore produces no matches instead of
 * spurious loops.
 *
 * Runs are then classified as periodic loops (contiguous repetition: run length >= lag)
 * or repeated segments (content appearing again later), with harmonics (2L, 3L...) and
 * transitive duplicates (A=B, B=C => one segment with 3 occurrences) merged.
 */

export interface DistanceMatrix {
  n: number;
  get(i: number, j: number): number;
}

/** Dense symmetric matrix stored as upper triangle in a flat Float32Array (n*n for speed). */
export class DenseMatrix implements DistanceMatrix {
  readonly data: Float32Array;
  constructor(public readonly n: number) {
    this.data = new Float32Array(n * n);
  }
  get(i: number, j: number): number {
    return i <= j ? this.data[i * this.n + j] : this.data[j * this.n + i];
  }
  set(i: number, j: number, v: number): void {
    if (i <= j) this.data[i * this.n + j] = v;
    else this.data[j * this.n + i] = v;
  }
}

export interface DiagRun {
  lag: number;
  /** Fractional lag from parabolic interpolation over neighbouring diagonals. */
  lagFine: number;
  start: number;
  /** Inclusive. */
  end: number;
  meanDist: number;
  /** Mean ratio dist/reference (lower = more distinctive). */
  meanRatio: number;
  matchedFraction: number;
}

export interface RunOptions {
  minLag: number;
  maxLag: number;
  minRun: number;
  maxGap: number;
  tauAbs: number;
  rho: number;
  /** Neighbouring-lag offsets used to measure distinctiveness. */
  deltas: number[];
  /** Minimum absolute margin (ref - d): neighbouring lags must genuinely look different. */
  minContrast: number;
}

export function findDiagonalRuns(D: DistanceMatrix, o: RunOptions, shouldAbort?: () => boolean): DiagRun[] {
  const n = D.n;
  const runs: DiagRun[] = [];
  const maxLag = Math.min(o.maxLag, n - o.minRun);
  for (let L = Math.max(1, o.minLag); L <= maxLag; L++) {
    if (shouldAbort && L % 64 === 0 && shouldAbort()) break;
    let runStart = -1;
    let lastMatch = -1;
    let sumD = 0;
    let sumR = 0;
    let matched = 0;
    const flush = () => {
      if (runStart >= 0) {
        const len = lastMatch - runStart + 1;
        if (len >= o.minRun && matched / len >= 0.7) {
          runs.push({
            lag: L,
            lagFine: L,
            start: runStart,
            end: lastMatch,
            meanDist: sumD / matched,
            meanRatio: sumR / matched,
            matchedFraction: matched / len,
          });
        }
      }
      runStart = -1;
      lastMatch = -1;
      sumD = 0;
      sumR = 0;
      matched = 0;
    };
    for (let i = 0; i + L < n; i++) {
      const d = D.get(i, i + L);
      let isMatch = false;
      let ratio = 1;
      if (d <= o.tauAbs) {
        // distinctiveness: compare with neighbouring lags; take the largest reference so that a
        // genuinely distinct repetition passes even if one neighbour happens to be similar.
        let ref = 0;
        let have = false;
        for (const delta of o.deltas) {
          const jm = i + L - delta;
          const jp = i + L + delta;
          if (jm > i) {
            ref = Math.max(ref, D.get(i, jm));
            have = true;
          }
          if (jp < n) {
            ref = Math.max(ref, D.get(i, jp));
            have = true;
          }
        }
        if (!have) {
          for (const delta of o.deltas) if (i + delta < n) ref = Math.max(ref, D.get(i, i + delta));
        }
        ratio = ref > 1e-9 ? d / ref : 1;
        isMatch = ratio <= o.rho && ref - d >= o.minContrast;
      }
      if (isMatch) {
        if (runStart < 0) runStart = i;
        else if (i - lastMatch - 1 > o.maxGap) {
          flush();
          runStart = i;
        }
        lastMatch = i;
        sumD += d;
        sumR += ratio;
        matched++;
      }
    }
    flush();
  }
  return suppressAdjacentLags(D, runs);
}

/** Collapse runs at lags L, L+1, ... (same repetition seen through sampling jitter) into the best one. */
function suppressAdjacentLags(D: DistanceMatrix, runs: DiagRun[]): DiagRun[] {
  runs.sort((a, b) => a.meanDist - b.meanDist || b.end - b.start - (a.end - a.start));
  const kept: DiagRun[] = [];
  for (const r of runs) {
    const dup = kept.find(
      (k) => Math.abs(k.lag - r.lag) <= Math.max(2, Math.round(k.lag * 0.02)) && overlap(k.start, k.end, r.start, r.end) > 0.3 * Math.min(k.end - k.start + 1, r.end - r.start + 1),
    );
    if (dup) {
      // extend coverage if the jittered run reaches further
      if (Math.abs(dup.lag - r.lag) <= 1) {
        dup.start = Math.min(dup.start, r.start);
        dup.end = Math.max(dup.end, r.end);
      }
      continue;
    }
    kept.push({ ...r });
  }
  for (const k of kept) k.lagFine = refineLag(D, k);
  return kept;
}

function meanDiag(D: DistanceMatrix, lag: number, start: number, end: number): number {
  let s = 0;
  let c = 0;
  for (let i = start; i <= end; i++) {
    if (i + lag < D.n && i + lag > i) {
      s += D.get(i, i + lag);
      c++;
    }
  }
  return c ? s / c : Infinity;
}

/** Parabolic interpolation of the diagonal cost around the run lag (sub-sample lag estimate). */
export function refineLag(D: DistanceMatrix, r: DiagRun): number {
  const e = Math.min(r.end, D.n - r.lag - 2);
  const c0 = meanDiag(D, r.lag, r.start, e);
  const cm = meanDiag(D, r.lag - 1, r.start, e);
  const cp = meanDiag(D, r.lag + 1, r.start, e);
  if (!Number.isFinite(cm) || !Number.isFinite(cp)) return r.lag;
  const denom = cm - 2 * c0 + cp;
  if (denom <= 1e-12) return r.lag;
  const off = (0.5 * (cm - cp)) / denom;
  return r.lag + Math.max(-0.5, Math.min(0.5, off));
}

export function overlap(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0) + 1);
}

export interface RawCandidate {
  kind: 'periodic' | 'repeated-segment';
  /** All values in feature-frame units. */
  start: number;
  length: number;
  period: number;
  occurrences: number[];
  spanStart: number;
  spanEnd: number;
  meanDist: number;
  meanRatio: number;
  harmonicsMerged: number;
  duplicatesMerged: number;
  runs: DiagRun[];
}

/** Groups runs into loop candidates: periodic loops (with harmonics merged) and repeated segments. */
export function groupRuns(runs: DiagRun[], n: number): RawCandidate[] {
  const periodicRuns: DiagRun[] = [];
  const segmentRuns: DiagRun[] = [];
  for (const r of runs) {
    const len = r.end - r.start + 1;
    const tol = Math.max(2, Math.round(r.lag * 0.1));
    if (len + tol >= r.lag) periodicRuns.push(r);
    else segmentRuns.push(r);
  }

  // ---- periodic loops: smallest lag first; merge harmonics k*L that overlap the span ----
  periodicRuns.sort((a, b) => a.lag - b.lag || a.meanDist - b.meanDist);
  const periodic: RawCandidate[] = [];
  for (const r of periodicRuns) {
    const spanStart = r.start;
    const spanEnd = Math.min(n - 1, r.end + r.lag);
    const host = periodic.find((p) => {
      const k = Math.round(r.lagFine / p.period);
      if (k < 2) return false;
      const tol = Math.max(1.5, p.period * 0.04 * k);
      return Math.abs(r.lagFine - k * p.period) <= tol && overlap(p.spanStart, p.spanEnd, spanStart, spanEnd) > 0.5 * (spanEnd - spanStart + 1);
    });
    if (host) {
      host.harmonicsMerged++;
      host.spanStart = Math.min(host.spanStart, spanStart);
      host.spanEnd = Math.max(host.spanEnd, spanEnd);
      continue;
    }
    // same lag, disjoint spans (e.g. loop interrupted) — keep separate; overlapping same lag merges
    const same = periodic.find(
      (p) => Math.abs(p.period - r.lagFine) <= Math.max(1, p.period * 0.02) && overlap(p.spanStart, p.spanEnd, spanStart, spanEnd) > 0,
    );
    if (same) {
      same.duplicatesMerged++;
      same.spanStart = Math.min(same.spanStart, spanStart);
      same.spanEnd = Math.max(same.spanEnd, spanEnd);
      same.start = same.spanStart;
      same.runs.push(r);
      continue;
    }
    periodic.push({
      kind: 'periodic',
      start: r.start,
      length: r.lagFine,
      period: r.lagFine,
      occurrences: [],
      spanStart,
      spanEnd,
      meanDist: r.meanDist,
      meanRatio: r.meanRatio,
      harmonicsMerged: 0,
      duplicatesMerged: 0,
      runs: [r],
    });
  }
  for (const p of periodic) {
    p.occurrences = [];
    for (let t = p.spanStart; t + p.period <= p.spanEnd + 1 + Math.max(1, p.period * 0.1); t += p.period) p.occurrences.push(t);
  }

  // ---- repeated segments: union occurrence intervals linked by runs ----
  interface Occ {
    s: number;
    e: number;
    parent: number;
  }
  const occs: Occ[] = [];
  const find = (x: number): number => (occs[x].parent === x ? x : (occs[x].parent = find(occs[x].parent)));
  const addOcc = (s: number, e: number): number => {
    for (let i = 0; i < occs.length; i++) {
      const o = occs[i];
      const ov = overlap(o.s, o.e, s, e);
      const union = Math.max(o.e, e) - Math.min(o.s, s) + 1;
      if (ov / union >= 0.5) {
        o.s = Math.min(o.s, s);
        o.e = Math.max(o.e, e);
        return i;
      }
    }
    occs.push({ s, e, parent: occs.length });
    return occs.length - 1;
  };
  const runInfo: { a: number; b: number; r: DiagRun }[] = [];
  for (const r of segmentRuns) {
    // drop segment runs that are harmonics inside a periodic span
    const inPeriodic = periodic.some((p) => {
      const k = r.lagFine / p.period;
      return (
        Math.abs(k - Math.round(k)) * p.period <= Math.max(1.5, p.period * 0.05) &&
        r.start >= p.spanStart - 2 &&
        r.end + r.lag <= p.spanEnd + 2
      );
    });
    if (inPeriodic) {
      continue;
    }
    const a = addOcc(r.start, r.end);
    const b = addOcc(r.start + r.lag, r.end + r.lag);
    runInfo.push({ a, b, r });
  }
  for (const { a, b } of runInfo) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) occs[rb].parent = ra;
  }
  const groups = new Map<number, { occ: Set<number>; runs: DiagRun[] }>();
  for (const { a, b, r } of runInfo) {
    const root = find(a);
    let g = groups.get(root);
    if (!g) {
      g = { occ: new Set(), runs: [] };
      groups.set(root, g);
    }
    g.occ.add(a);
    g.occ.add(b);
    g.runs.push(r);
  }
  const segments: RawCandidate[] = [];
  for (const g of groups.values()) {
    const list = [...g.occ].map((i) => occs[i]).sort((x, y) => x.s - y.s);
    const length = list.reduce((s, o) => s + (o.e - o.s + 1), 0) / list.length;
    const best = g.runs.reduce((a, b) => (a.meanDist <= b.meanDist ? a : b));
    segments.push({
      kind: 'repeated-segment',
      start: list[0].s,
      length,
      period: list.length > 1 ? list[1].s - list[0].s : best.lagFine,
      occurrences: list.map((o) => o.s),
      spanStart: list[0].s,
      spanEnd: list[list.length - 1].e,
      meanDist: g.runs.reduce((s, r) => s + r.meanDist, 0) / g.runs.length,
      meanRatio: g.runs.reduce((s, r) => s + r.meanRatio, 0) / g.runs.length,
      harmonicsMerged: 0,
      duplicatesMerged: g.runs.length - 1,
      runs: g.runs,
    });
  }
  return [...periodic, ...segments];
}

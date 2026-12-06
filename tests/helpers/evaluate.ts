import type { AnalysisResult, LoopCandidate } from '../../src/engine/types';

export interface Truth {
  stream: 'video' | 'audio' | 'combined';
  kind: 'periodic' | 'repeated-segment';
  period: number;
  start: number;
  duration?: number;
  repetitions: number;
}

export interface MatchRecord {
  truth: Truth;
  detected: LoopCandidate | null;
  periodErrorMs?: number;
  startErrorMs?: number;
  endErrorMs?: number;
  repetitionsDetected?: number;
}

export interface FixtureEval {
  file: string;
  category: string;
  tp: number;
  fp: number;
  fn: number;
  matches: MatchRecord[];
  falsePositives: { stream: string; start: number; period: number; kind: string }[];
  ms: number;
}

/** A detection matches a truth if stream & kind agree, the period is within tolerance and the start is within tolerance. */
export function evaluate(file: string, category: string, truths: Truth[], res: AnalysisResult, ms: number): FixtureEval {
  const pools: Record<string, LoopCandidate[]> = { video: [...res.video], audio: [...res.audio], combined: [...res.combined] };
  const matches: MatchRecord[] = [];
  const used = new Set<string>();
  for (const t of truths) {
    const fps = res.media.fps ?? 30;
    const perTol = t.stream === 'audio' ? 0.012 : 1.5 / fps;
    const startTol = t.stream === 'audio' ? 0.05 : 2.5 / fps;
    let best: LoopCandidate | null = null;
    let bestErr = Infinity;
    for (const c of pools[t.stream]) {
      if (used.has(c.id) || c.kind !== t.kind) continue;
      const pe = Math.abs(c.period - t.period);
      const se = Math.abs(c.detected.start - t.start);
      if (pe <= perTol && se <= startTol && pe + se < bestErr) {
        best = c;
        bestErr = pe + se;
      }
    }
    if (best) {
      used.add(best.id);
      const trueEnd = t.start + (t.duration ?? t.period);
      matches.push({
        truth: t,
        detected: best,
        periodErrorMs: Math.abs(best.period - t.period) * 1000,
        startErrorMs: Math.abs(best.detected.start - t.start) * 1000,
        endErrorMs: Math.abs(best.detected.end - trueEnd) * 1000,
        repetitionsDetected: best.repetitions,
      });
    } else matches.push({ truth: t, detected: null });
  }
  const falsePositives: FixtureEval['falsePositives'] = [];
  for (const s of ['video', 'audio', 'combined'] as const) {
    for (const c of pools[s]) if (!used.has(c.id)) falsePositives.push({ stream: s, start: c.detected.start, period: c.period, kind: c.kind });
  }
  const tp = matches.filter((m) => m.detected).length;
  return { file, category, tp, fp: falsePositives.length, fn: truths.length - tp, matches, falsePositives, ms };
}

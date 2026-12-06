/**
 * Detection benchmark on real encoded fixtures with known ground truth.
 * Produces docs/BENCHMARKS.md and docs/benchmark-results.json.
 * Run `npm run fixtures` first (CI does this automatically).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runPipeline } from '../src/engine/pipeline';
import { DEFAULT_SETTINGS } from '../src/engine/types';
import { probe, FfmpegFrameSource, decodeAudio } from './helpers/media';
import { evaluate, type FixtureEval, type Truth } from './helpers/evaluate';

const FIX = join(__dirname, 'fixtures');
const manifestPath = join(FIX, 'manifest.json');

interface Entry {
  file: string;
  category: string;
  truth: Truth[];
}

const results: FixtureEval[] = [];

describe('loop detection benchmark', () => {
  beforeAll(() => {
    if (!existsSync(manifestPath)) throw new Error('Fixtures missing: run `npm run fixtures`');
  });

  const manifest: Entry[] = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : [];
  for (const entry of manifest) {
    it(`${entry.file} — ${entry.category}`, async () => {
      const file = join(FIX, entry.file);
      const info = probe(file);
      const t0 = performance.now();
      const frames = info.hasVideo ? new FfmpegFrameSource(file, info) : undefined;
      const audio = info.hasAudio ? decodeAudio(file) : undefined;
      const res = await runPipeline({
        media: info,
        frames,
        fpsSource: 'ffmpeg-probe',
        audio,
        settings: { ...DEFAULT_SETTINGS, mode: 'combined' },
      });
      const ms = performance.now() - t0;
      const ev = evaluate(entry.file, entry.category, entry.truth, res, ms);
      results.push(ev);
      const summary = (c: { stream: string; kind: string; detected: { start: number; end: number }; period: number; repetitions: number; score: number }) =>
        `${c.stream}/${c.kind} start=${c.detected.start.toFixed(3)} end=${c.detected.end.toFixed(3)} period=${c.period.toFixed(4)} reps=${c.repetitions.toFixed(2)} score=${c.score.toFixed(2)}`;
      console.log(
        `\n[${entry.file}] TP=${ev.tp} FP=${ev.fp} FN=${ev.fn} (${ms.toFixed(0)} ms)\n` +
          [...res.video, ...res.audio, ...res.combined].map((c) => '   ' + summary(c)).join('\n'),
      );
    });
  }

  it('aggregate metrics meet minimum quality bar', () => {
    const tp = results.reduce((s, r) => s + r.tp, 0);
    const fp = results.reduce((s, r) => s + r.fp, 0);
    const fn = results.reduce((s, r) => s + r.fn, 0);
    const precision = tp + fp ? tp / (tp + fp) : 1;
    const recall = tp + fn ? tp / (tp + fn) : 1;
    const matched = results.flatMap((r) => r.matches.filter((m) => m.detected));
    const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const max = (xs: number[]) => (xs.length ? Math.max(...xs) : 0);
    const per = (s: string) => matched.filter((m) => m.truth.stream === s);
    const stats = (s: string) => ({
      matched: per(s).length,
      meanPeriodErrorMs: mean(per(s).map((m) => m.periodErrorMs!)),
      maxPeriodErrorMs: max(per(s).map((m) => m.periodErrorMs!)),
      meanStartErrorMs: mean(per(s).map((m) => m.startErrorMs!)),
      maxStartErrorMs: max(per(s).map((m) => m.startErrorMs!)),
      meanEndErrorMs: mean(per(s).map((m) => m.endErrorMs!)),
    });
    const out = {
      generatedAt: new Date().toISOString(),
      settings: DEFAULT_SETTINGS,
      totals: { tp, fp, fn, precision, recall, f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0 },
      video: stats('video'),
      audio: stats('audio'),
      combined: stats('combined'),
      fixtures: results.map((r) => ({
        file: r.file,
        category: r.category,
        tp: r.tp,
        fp: r.fp,
        fn: r.fn,
        ms: Math.round(r.ms),
        matches: r.matches.map((m) => ({
          truth: m.truth,
          found: !!m.detected,
          periodErrorMs: m.periodErrorMs,
          startErrorMs: m.startErrorMs,
          endErrorMs: m.endErrorMs,
          repetitionsDetected: m.repetitionsDetected,
        })),
        falsePositives: r.falsePositives,
      })),
    };
    const docs = join(__dirname, '..', 'docs');
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, 'benchmark-results.json'), JSON.stringify(out, null, 2));
    writeFileSync(join(docs, 'BENCHMARKS.md'), toMarkdown(out));
    console.log(JSON.stringify(out.totals, null, 2));
    expect(precision).toBeGreaterThanOrEqual(0.85);
    expect(recall).toBeGreaterThanOrEqual(0.85);
  });
});

function f(n: number | undefined, d = 1): string {
  return n === undefined ? '—' : n.toFixed(d);
}

function toMarkdown(o: any): string {
  const lines: string[] = [];
  lines.push('# R1 Loop Detector — Detection Benchmark');
  lines.push('');
  lines.push(`Generated automatically by \`npm test\` (tests/benchmark.test.ts) at ${o.generatedAt}.`);
  lines.push('Fixtures are real H.264/VP9/AAC/MP3/WAV files rendered by `scripts/make-fixtures.mjs` with known repetitions,');
  lines.push('decoded with native FFmpeg and analysed by the same engine code the website runs in a Web Worker.');
  lines.push('');
  lines.push('## Totals');
  lines.push('');
  lines.push('| TP | FP | FN | Precision | Recall | F1 |');
  lines.push('|---:|---:|---:|---:|---:|---:|');
  const t = o.totals;
  lines.push(`| ${t.tp} | ${t.fp} | ${t.fn} | ${f(t.precision, 3)} | ${f(t.recall, 3)} | ${f(t.f1, 3)} |`);
  lines.push('');
  lines.push('## Timestamp accuracy (matched loops)');
  lines.push('');
  lines.push('| Stream | Matched | Mean period err (ms) | Max period err (ms) | Mean start err (ms) | Max start err (ms) | Mean end err (ms) |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const s of ['video', 'audio', 'combined']) {
    const x = o[s];
    lines.push(`| ${s} | ${x.matched} | ${f(x.meanPeriodErrorMs, 2)} | ${f(x.maxPeriodErrorMs, 2)} | ${f(x.meanStartErrorMs, 2)} | ${f(x.maxStartErrorMs, 2)} | ${f(x.meanEndErrorMs, 2)} |`);
  }
  lines.push('');
  lines.push('Video fixtures are 15 fps (one frame = 66.7 ms). Audio errors are measured against sample-exact ground truth.');
  lines.push('');
  lines.push('## Per fixture');
  lines.push('');
  lines.push('| Fixture | Category | TP | FP | FN | Time (ms) | Notes |');
  lines.push('|---|---|---:|---:|---:|---:|---|');
  for (const r of o.fixtures) {
    const notes = [
      ...r.matches.map((m: any) =>
        m.found
          ? `${m.truth.stream} ${m.truth.period}s: period err ${f(m.periodErrorMs, 1)} ms, start err ${f(m.startErrorMs, 1)} ms, reps ${f(m.repetitionsDetected, 2)}`
          : `**missed** ${m.truth.stream} ${m.truth.period}s`,
      ),
      ...r.falsePositives.map((p: any) => `**false positive** ${p.stream} ${p.kind} @${f(p.start, 2)}s period ${f(p.period, 3)}s`),
    ].join('<br>');
    lines.push(`| ${r.file} | ${r.category} | ${r.tp} | ${r.fp} | ${r.fn} | ${r.ms} | ${notes || 'no loops expected, none reported'} |`);
  }
  lines.push('');
  return lines.join('\n');
}

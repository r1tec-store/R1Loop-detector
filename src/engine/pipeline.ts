/**
 * Orchestrates the multi-stage pipeline:
 * 1 media analysis · 2 extraction · 3 fingerprints · 4 candidate discovery · 5 sequence comparison
 * 6 motion continuity · 7 boundary refinement · 8 verification · 9 results.
 * Video and audio are analysed independently; combined candidates are derived afterwards
 * without discarding independent loops.
 */
import type { AnalysisResult, AnalysisSettings, AudioInput, FrameSource, LoopCandidate, MediaInfo, ProgressFn, FpsSource } from './types';
import { STAGES } from './types';
import { analyzeVideo, type FeatureStore } from './video/detect';
import { analyzeAudio } from './audio/detect';
import { measureAudioSeam } from './audio/detect';

export interface PipelineInput {
  media: MediaInfo;
  frames?: FrameSource;
  fpsSource?: FpsSource;
  audio?: AudioInput;
  settings: AnalysisSettings;
  progress?: ProgressFn;
  shouldAbort?: () => boolean;
  featureStore?: FeatureStore;
}

export async function runPipeline(input: PipelineInput): Promise<AnalysisResult> {
  const { settings, media } = input;
  const shouldAbort = input.shouldAbort ?? (() => false);
  const prog = (stage: number, frac: number, detail?: string) => input.progress?.(stage, STAGES[stage], frac, detail);
  const timings: { stage: string; ms: number }[] = [];
  const notes: string[] = [];
  const t0 = now();
  prog(0, 1, 'Media metadata');
  timings.push({ stage: STAGES[0], ms: now() - t0 });

  const wantVideo = settings.mode !== 'audio' && !!input.frames && media.hasVideo;
  const wantAudio = settings.mode !== 'video' && !!input.audio && media.hasAudio;
  if (settings.mode !== 'audio' && !wantVideo) notes.push('No video stream available for visual analysis.');
  if (settings.mode !== 'video' && !wantAudio) notes.push('No decodable audio stream available for audio analysis.');

  let video: LoopCandidate[] = [];
  let audio: LoopCandidate[] = [];
  const overview: AnalysisResult['overview'] = { videoTimes: [], videoMotion: [], videoBrightness: [], audioEnvelope: [], audioEnvelopeRate: 0 };
  let videoSamples = 0;
  let videoSampleFps = 0;
  let audioFp = 0;
  let audioRate = 0;

  if (wantVideo) {
    const tv = now();
    const va = await analyzeVideo(input.frames!, input.fpsSource ?? 'assumed', settings, prog, shouldAbort, input.featureStore);
    video = va.candidates;
    videoSamples = va.samples;
    videoSampleFps = va.sampleFps;
    overview.videoTimes = va.times;
    overview.videoMotion = va.motion;
    overview.videoBrightness = va.brightness;
    notes.push(...va.notes);
    timings.push({ stage: 'Video analysis', ms: now() - tv });
  }
  if (shouldAbort()) throw new Error('aborted');
  if (wantAudio) {
    const ta = now();
    const aa = analyzeAudio(input.audio!, settings, prog, shouldAbort);
    audio = aa.candidates;
    audioFp = aa.features.nFp;
    audioRate = aa.features.fpRate;
    overview.audioEnvelope = Array.from(aa.envelope);
    overview.audioEnvelopeRate = aa.envelopeRate;
    notes.push(...aa.notes);
    timings.push({ stage: 'Audio analysis', ms: now() - ta });
  }

  prog(7, 0.8, 'Relations between candidates');
  video = suppressHarmonics(video);
  audio = suppressHarmonics(audio);
  computeRelations(video);
  computeRelations(audio);
  const combined = settings.mode === 'combined' ? combineCandidates(video, audio, input.audio) : [];
  prog(8, 1, 'Done');
  timings.push({ stage: 'Total', ms: now() - t0 });
  return {
    media,
    settings,
    video,
    audio,
    combined,
    diagnostics: { videoSamples, videoSampleFps, audioFingerprintFrames: audioFp, audioFeatureRate: audioRate, timings, notes },
    overview,
  };
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Removes candidates whose period is an integer multiple (>= 2) of a shorter *periodic* loop
 * covering the same region: those repetitions are implied by the shorter loop.
 */
export function suppressHarmonics(list: LoopCandidate[]): LoopCandidate[] {
  const sorted = [...list].sort((a, b) => a.period - b.period);
  const kept: LoopCandidate[] = [];
  for (const c of sorted) {
    const host = kept.find((k) => {
      if (k.kind !== 'periodic') return false;
      const m = Math.round(c.period / k.period);
      if (m < 2) return false;
      const unit = k.video ? 1 / k.video.fps : 0.01;
      const tol = Math.max(unit * 1.5, k.period * 0.02 * m);
      if (Math.abs(c.period - m * k.period) > tol) return false;
      const ov = Math.min(c.spanEnd, k.spanEnd) - Math.max(c.spanStart, k.spanStart);
      return ov >= 0.5 * (c.spanEnd - c.spanStart);
    });
    if (host) {
      host.relations.harmonicsMerged++;
      continue;
    }
    kept.push(c);
  }
  return kept.sort((a, b) => b.score - a.score);
}

/** Marks nested and overlapping candidates (same stream). */
export function computeRelations(list: LoopCandidate[]): void {
  for (const a of list) {
    a.relations.nestedIn = [];
    a.relations.overlaps = [];
  }
  for (const a of list) {
    for (const b of list) {
      if (a === b) continue;
      const ov = Math.min(a.spanEnd, b.spanEnd) - Math.max(a.spanStart, b.spanStart);
      if (ov <= 0) continue;
      const aInB = a.spanStart >= b.spanStart - 0.05 && a.spanEnd <= b.spanEnd + 0.05;
      if (aInB && a.period < b.period * 0.95) a.relations.nestedIn.push(b.id);
      else if (!a.relations.nestedIn.includes(b.id)) a.relations.overlaps.push(b.id);
    }
  }
}

/**
 * Pairs video and audio candidates with matching periods and overlapping spans.
 * Sync offset = audio start - video start, wrapped into (-P/2, P/2].
 * The audio seam is re-measured at the *video* boundaries so the combined export is verified.
 */
export function combineCandidates(video: LoopCandidate[], audio: LoopCandidate[], audioIn?: AudioInput): LoopCandidate[] {
  const out: LoopCandidate[] = [];
  let n = 0;
  for (const v of video) {
    for (const a of audio) {
      const frameDur = v.video ? 1 / v.video.fps : 0.04;
      const pd = Math.abs(v.period - a.period);
      const tolerance = Math.max(frameDur * 1.5, v.period * 0.01);
      const ov = Math.min(v.spanEnd, a.spanEnd) - Math.max(v.spanStart, a.spanStart);
      if (ov <= 0 || ov < 0.3 * Math.min(v.spanEnd - v.spanStart, a.spanEnd - a.spanStart)) continue;
      const synchronized = pd <= tolerance;
      if (!synchronized) continue;
      // offset between where each stream's repetition was detected to begin (seam-optimised starts are arbitrary within a period)
      let off = a.detected.start - v.detected.start;
      const P = v.period;
      off = ((((off + P / 2) % P) + P) % P) - P / 2;
      let audioSeam = a.audio?.seam;
      if (audioIn && a.audio) {
        const sr = audioIn.sampleRate;
        const s = Math.round(v.start * sr);
        const e = Math.round(v.end * sr);
        if (e < audioIn.samples.length && s >= 0 && e - s > 64) audioSeam = measureAudioSeam(audioIn.samples, sr, s, e);
      }
      const audioQ = audioSeam?.quality ?? 0;
      out.push({
        ...v,
        id: `c${++n}`,
        stream: 'combined',
        score: Math.min(1, 0.55 * v.score + 0.45 * a.score) * (0.85 + 0.15 * audioQ),
        audio: a.audio && audioSeam ? { ...a.audio, seam: audioSeam } : a.audio,
        sync: { offsetSeconds: off, periodDifferenceSeconds: pd, synchronized },
        sources: { video: v.id, audio: a.id },
        relations: { nestedIn: [], overlaps: [], harmonicsMerged: 0, duplicatesMerged: 0 },
        provenance: { ...v.provenance, sync: 'measured', audioSeamAtVideoBoundaries: 'measured' },
      });
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

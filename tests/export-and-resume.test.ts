/**
 * Export: runs the exact FFmpeg argument lists the website builds (buildExportArgs) through the
 * native ffmpeg binary and checks frame counts, durations and that the first exported frame is
 * the requested source frame. Resume: an interrupted analysis resumes from cached fingerprints.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExportArgs, type ExportSpec } from '../src/media/ffmpeg';
import { runPipeline } from '../src/engine/pipeline';
import { DEFAULT_SETTINGS, type FrameFeatures } from '../src/engine/types';
import { probe, FfmpegFrameSource } from './helpers/media';

const FIX = join(__dirname, 'fixtures');
const out = mkdtempSync(join(tmpdir(), 'r1ld-'));
const ff = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

function countFrames(file: string): number {
  return Number(
    execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]).toString().trim(),
  );
}
function audioDuration(file: string): number {
  const s = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', '-']);
  return s.length / 2 / 48000;
}
function grayFrame(file: string, n: number): Uint8Array {
  return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `select=eq(n\\,${n}),scale=64:64,format=gray`, '-frames:v', '1', '-f', 'rawvideo', '-']);
}
function mad(a: Uint8Array, b: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

const base: ExportSpec = {
  format: 'mp4',
  includeVideo: true,
  includeAudio: false,
  startFrame: 17,
  endFrame: 77,
  fps: 15,
  mode: 'accurate',
  repeat: 1,
  videoCrossfadeFrames: 0,
  audioCrossfadeMs: 0,
  maxHeight: 0,
  baseName: 'x',
};

describe.skipIf(!existsSync(join(FIX, 'flame_loop.mp4')))('FFmpeg export (website argument lists, native ffmpeg)', () => {
  it('frame-accurate MP4 trim has exact frame count and starts on the requested frame', () => {
    const src = join(FIX, 'flame_loop.mp4');
    const dst = join(out, 'a.mp4');
    ff(buildExportArgs(base, src, dst).slice());
    expect(countFrames(dst)).toBe(60);
    const first = grayFrame(dst, 0);
    const d17 = mad(first, grayFrame(src, 17));
    const d16 = mad(first, grayFrame(src, 16));
    const d18 = mad(first, grayFrame(src, 18));
    expect(d17).toBeLessThan(d16);
    expect(d17).toBeLessThan(d18);
  });
  it('video crossfade keeps the loop length unchanged', () => {
    const dst = join(out, 'b.mp4');
    ff(buildExportArgs({ ...base, videoCrossfadeFrames: 8 }, join(FIX, 'flame_loop.mp4'), dst));
    expect(countFrames(dst)).toBe(60);
  });
  it('WebM export works', () => {
    const dst = join(out, 'c.webm');
    ff(buildExportArgs({ ...base, format: 'webm' }, join(FIX, 'flame_loop.mp4'), dst));
    expect(countFrames(dst)).toBe(60);
  });
  it('combined A/V export with audio crossfade has matching audio length', () => {
    const dst = join(out, 'd.mp4');
    ff(buildExportArgs({ ...base, includeAudio: true, startFrame: 0, endFrame: 60, audioStart: 0, audioEnd: 4, audioCrossfadeMs: 120 }, join(FIX, 'av_synced_loop.mp4'), dst));
    expect(countFrames(dst)).toBe(60);
    expect(Math.abs(audioDuration(dst) - 4)).toBeLessThan(0.03); // AAC frame granularity
  });
  it('audio-only WAV export is sample-exact', () => {
    const dst = join(out, 'e.wav');
    ff(buildExportArgs({ ...base, format: 'wav', includeVideo: false, includeAudio: true, audioStart: 1.0, audioEnd: 3.2 }, join(FIX, 'audio_wind_loop.wav'), dst));
    expect(Math.abs(audioDuration(dst) - 2.2)).toBeLessThan(1 / 44100 + 1e-6);
  });
});

describe.skipIf(!existsSync(join(FIX, 'rain_loop.mp4')))('interrupted job resumes from cached fingerprints', () => {
  it('aborts midway, resumes, and produces the same result as an uninterrupted run', async () => {
    const file = join(FIX, 'rain_loop.mp4');
    const info = probe(file);
    const store = new Map<number, FrameFeatures>();
    const featureStore = {
      getMany: async (idx: number[]) => idx.map((i) => store.get(i)),
      putMany: async (l: FrameFeatures[]) => void l.forEach((f) => store.set(f.frameIndex, f)),
    };
    const settings = { ...DEFAULT_SETTINGS, mode: 'video' as const };
    let calls = 0;
    const src = new FfmpegFrameSource(file, info);
    const counting = { ...src, fps: src.fps, frameCount: src.frameCount, duration: src.duration, size: src.size, getFrames: (i: number[]) => ((calls += i.length), src.getFrames(i)) };
    let abortAfter = 80;
    await expect(
      runPipeline({ media: info, frames: counting, settings, featureStore, shouldAbort: () => calls >= abortAfter }),
    ).rejects.toThrow('aborted');
    const cachedBefore = store.size;
    expect(cachedBefore).toBeGreaterThan(0);
    calls = 0;
    abortAfter = Infinity;
    const resumed = await runPipeline({ media: info, frames: counting, settings, featureStore });
    expect(calls).toBeLessThan(src.frameCount); // cached frames were not decoded again
    expect(resumed.diagnostics.notes.some((n) => n.startsWith('Resumed'))).toBe(true);
    const fresh = await runPipeline({ media: info, frames: new FfmpegFrameSource(file, info), settings });
    expect(resumed.video.map((c) => [c.video!.startFrame, c.video!.endFrame])).toEqual(fresh.video.map((c) => [c.video!.startFrame, c.video!.endFrame]));
  });
});

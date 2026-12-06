/**
 * Browser media loading: metadata, frame-rate determination, deterministic frame extraction
 * by seeking (frame k is sampled at (k + 0.5) / fps), and audio decoding via Web Audio.
 */
import type { FpsSource, MediaInfo, RgbaFrame } from '../engine/types';
import { parseMp4 } from './mp4';

export interface LoadedMedia {
  file: File;
  url: string;
  info: MediaInfo;
  fpsSource: FpsSource;
  isAudioOnly: boolean;
}

export const ACCEPT = 'video/*,audio/*,.mkv,.mov,.mp4,.m4v,.webm,.ogv,.avi,.mp3,.wav,.m4a,.aac,.ogg,.opus,.flac';
export const MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024; // 4 GB hard limit (browser memory is the practical limit)

function waitEvent(el: HTMLMediaElement, ok: string, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for media (${ok})`));
    }, timeoutMs);
    const onOk = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error(el.error?.message || 'This browser cannot decode the media file'));
    };
    const cleanup = () => {
      clearTimeout(t);
      el.removeEventListener(ok, onOk);
      el.removeEventListener('error', onErr);
    };
    el.addEventListener(ok, onOk, { once: true });
    el.addEventListener('error', onErr, { once: true });
  });
}

export function createHiddenVideo(url: string): HTMLVideoElement {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  v.crossOrigin = 'anonymous';
  v.src = url;
  Object.assign(v.style, { position: 'fixed', left: '-10px', top: '-10px', width: '2px', height: '2px', opacity: '0.01', pointerEvents: 'none' });
  document.body.appendChild(v);
  return v;
}

/** Measures the frame interval from presented frames' media timestamps (requestVideoFrameCallback). */
async function measurePlaybackFps(v: HTMLVideoElement): Promise<number | null> {
  const anyV = v as HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime: number; presentedFrames: number }) => void) => number;
  };
  if (!anyV.requestVideoFrameCallback) return null;
  const times: number[] = [];
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      v.pause();
      resolve();
    };
    const cb = (_n: number, meta: { mediaTime: number }) => {
      times.push(meta.mediaTime);
      if (times.length >= 24) finish();
      else anyV.requestVideoFrameCallback!(cb);
    };
    anyV.requestVideoFrameCallback!(cb);
    v.currentTime = 0;
    v.play().catch(finish);
    setTimeout(finish, 2500);
  });
  v.pause();
  const diffs: number[] = [];
  for (let i = 1; i < times.length; i++) {
    const d = times[i] - times[i - 1];
    if (d > 1e-4) diffs.push(d);
  }
  if (diffs.length < 5) return null;
  diffs.sort((a, b) => a - b);
  // smallest consistent interval = one frame (dropped frames give multiples)
  const minD = diffs[0];
  const single = diffs.filter((d) => d < minD * 1.5);
  const mean = single.reduce((s, d) => s + d, 0) / single.length;
  const fps = 1 / mean;
  // snap to common rates when within 0.3 %
  for (const c of [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 12, 15, 120]) if (Math.abs(fps - c) / c < 0.003) return c === 23.976 ? 24000 / 1001 : c === 29.97 ? 30000 / 1001 : c === 59.94 ? 60000 / 1001 : c;
  return fps;
}

export async function loadMedia(file: File): Promise<LoadedMedia> {
  if (file.size > MAX_FILE_BYTES) throw new Error('File exceeds the 4 GB limit for in-browser processing.');
  if (file.size === 0) throw new Error('The file is empty.');
  const url = URL.createObjectURL(file);
  const isAudioOnly = file.type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|opus|flac)$/i.test(file.name);
  const mp4 = await parseMp4(file);
  const el = isAudioOnly ? document.createElement('audio') : createHiddenVideo(url);
  if (isAudioOnly) {
    el.preload = 'metadata';
    el.src = url;
  }
  try {
    if (el.readyState < 1) await waitEvent(el, 'loadedmetadata');
    const duration = Number.isFinite(el.duration) ? el.duration : mp4?.durationSec ?? 0;
    if (!duration) throw new Error('Could not determine media duration.');
    const v = el as HTMLVideoElement;
    const hasVideo = !isAudioOnly && v.videoWidth > 0;
    let fps: number | undefined;
    let fpsSource: FpsSource = 'assumed';
    let frameCount: number | undefined;
    if (hasVideo) {
      if (mp4 && mp4.frameCount > 0 && mp4.fps > 0 && mp4.cfr) {
        fps = mp4.fps;
        frameCount = mp4.frameCount;
        fpsSource = 'container';
      } else {
        if (v.readyState < 2) await waitEvent(v, 'loadeddata').catch(() => undefined);
        const measured = await measurePlaybackFps(v);
        if (measured) {
          fps = measured;
          fpsSource = 'playback-measured';
        } else {
          fps = mp4?.fps || 30;
          fpsSource = mp4?.fps ? 'container' : 'assumed';
        }
        frameCount = Math.max(1, Math.floor(duration * fps + 1e-3));
      }
    }
    const info: MediaInfo = {
      duration,
      hasVideo,
      // decodability is verified later by actually decoding; container hint first
      hasAudio: isAudioOnly || (mp4 ? mp4.hasAudio : true),
      width: hasVideo ? v.videoWidth : undefined,
      height: hasVideo ? v.videoHeight : undefined,
      fps,
      fpsSource,
      frameCount,
      startTime: mp4?.startOffsetSec ?? 0,
      audioSampleRate: mp4?.audioSampleRate,
      container: file.type || file.name.split('.').pop(),
      videoCodec: mp4?.codec,
    };
    return { file, url, info, fpsSource, isAudioOnly };
  } finally {
    if (!isAudioOnly) {
      (el as HTMLVideoElement).removeAttribute('src');
      el.load();
      el.remove();
    }
  }
}

/** Seeks a dedicated hidden <video> and captures square RGBA frames at analysis resolution. */
export class BrowserFrameExtractor {
  private video: HTMLVideoElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private ready: Promise<void>;
  constructor(
    url: string,
    private fps: number,
    private duration: number,
    readonly size: number,
  ) {
    this.video = createHiddenVideo(url);
    this.canvas = document.createElement('canvas');
    this.canvas.width = size;
    this.canvas.height = size;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
    this.ready = this.video.readyState >= 2 ? Promise.resolve() : waitEvent(this.video, 'loadeddata', 30000);
  }

  private queue: Promise<unknown> = Promise.resolve();
  /** Serializes operations: a single <video> element can only perform one seek at a time. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  timeOfFrame(k: number): number {
    return Math.min(this.duration - 0.25 / this.fps, (k + 0.5) / this.fps);
  }

  private async seek(t: number): Promise<void> {
    const v = this.video;
    if (Math.abs(v.currentTime - t) < 1e-6 && v.readyState >= 2) return;
    const p = waitEvent(v, 'seeked', 10000);
    v.currentTime = t;
    await p;
  }

  getFrames(indices: number[]): Promise<RgbaFrame[]> {
    return this.exclusive(() => this.getFramesNow(indices));
  }

  private async getFramesNow(indices: number[]): Promise<RgbaFrame[]> {
    await this.ready;
    const out: RgbaFrame[] = [];
    for (const k of indices) {
      await this.seek(this.timeOfFrame(k));
      this.ctx.drawImage(this.video, 0, 0, this.size, this.size);
      const data = this.ctx.getImageData(0, 0, this.size, this.size).data;
      out.push({ frameIndex: k, time: k / this.fps, size: this.size, data });
    }
    return out;
  }

  /** Small JPEG thumbnail (for timeline) of the frame at time t. */
  thumbnail(t: number, w = 96): Promise<string> {
    return this.exclusive(() => this.thumbnailNow(t, w));
  }

  private async thumbnailNow(t: number, w: number): Promise<string> {
    await this.ready;
    await this.seek(Math.min(this.duration - 0.01, Math.max(0, t)));
    const vw = this.video.videoWidth || 16;
    const vh = this.video.videoHeight || 9;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = Math.max(1, Math.round((w * vh) / vw));
    c.getContext('2d')!.drawImage(this.video, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.7);
  }

  /** Full-resolution still (for the seam inspector). */
  still(frame: number, maxW = 480): Promise<HTMLCanvasElement> {
    return this.exclusive(() => this.stillNow(frame, maxW));
  }

  private async stillNow(frame: number, maxW: number): Promise<HTMLCanvasElement> {
    await this.ready;
    await this.seek(this.timeOfFrame(frame));
    const vw = this.video.videoWidth || 16;
    const vh = this.video.videoHeight || 9;
    const scale = Math.min(1, maxW / vw);
    const c = document.createElement('canvas');
    c.width = Math.round(vw * scale);
    c.height = Math.round(vh * scale);
    c.getContext('2d')!.drawImage(this.video, 0, 0, c.width, c.height);
    return c;
  }

  dispose(): void {
    this.video.removeAttribute('src');
    this.video.load();
    this.video.remove();
  }
}

export interface DecodedAudio {
  buffer: AudioBuffer;
  mono: Float32Array;
  sampleRate: number;
}

/** Decodes audio with Web Audio at a duration-dependent rate (memory budget for mobile). */
export async function decodeAudio(file: File, duration: number, sourceRate?: number): Promise<DecodedAudio | null> {
  // keep the source rate for short media (sample-exact WAV export); reduce for long media (memory)
  const native = sourceRate && sourceRate >= 8000 && sourceRate <= 48000 ? sourceRate : 44100;
  const rate = duration <= 360 ? native : duration <= 1200 ? 22050 : 11025;
  if (file.size > 700 * 1024 * 1024) return null; // too large to hold the compressed file in memory twice
  const AC = (window.OfflineAudioContext || (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext);
  const ctx = new AC(1, 1, rate);
  let buffer: AudioBuffer;
  try {
    const bytes = await file.arrayBuffer();
    buffer = await ctx.decodeAudioData(bytes);
  } catch {
    return null;
  }
  if (!buffer.length) return null;
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const ch = buffer.getChannelData(c);
    for (let i = 0; i < ch.length; i++) mono[i] += ch[i] / buffer.numberOfChannels;
  }
  let peak = 0;
  for (let i = 0; i < mono.length; i += 7) peak = Math.max(peak, Math.abs(mono[i]));
  if (peak < 1e-5) return { buffer, mono, sampleRate: buffer.sampleRate }; // silent track still reported
  return { buffer, mono, sampleRate: buffer.sampleRate };
}

/** Stable key identifying a file + analysis configuration (for caches / resume). */
export function jobKeyFor(file: File, extra: string): string {
  let h = 2166136261;
  const s = `${file.name}|${file.size}|${file.lastModified}|${extra}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + '-' + file.size.toString(36);
}

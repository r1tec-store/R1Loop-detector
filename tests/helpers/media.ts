/**
 * Node-side media access for tests: decodes REAL encoded fixtures with the native ffmpeg
 * binary (same decoded pixels/PCM a browser would see, modulo decoder differences) and
 * exposes them through the engine's FrameSource / AudioInput interfaces.
 */
import { execFileSync } from 'node:child_process';
import type { AudioInput, FrameSource, MediaInfo, RgbaFrame } from '../../src/engine/types';

export function probe(file: string): MediaInfo {
  const json = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { maxBuffer: 1 << 26 }).toString(),
  );
  const v = json.streams.find((s: any) => s.codec_type === 'video');
  const a = json.streams.find((s: any) => s.codec_type === 'audio');
  const duration = Number(json.format.duration);
  let fps: number | undefined;
  if (v) {
    const [n, d] = String(v.r_frame_rate).split('/').map(Number);
    fps = n / (d || 1);
  }
  return {
    duration,
    hasVideo: !!v,
    hasAudio: !!a,
    width: v?.width,
    height: v?.height,
    fps,
    fpsSource: 'ffmpeg-probe',
    frameCount: v ? Math.round(duration * fps!) : undefined,
    audioSampleRate: a ? Number(a.sample_rate) : undefined,
  };
}

export class FfmpegFrameSource implements FrameSource {
  readonly fps: number;
  readonly frameCount: number;
  readonly duration: number;
  readonly size: number;
  private buf: Buffer;
  constructor(file: string, info: MediaInfo, size = 128) {
    this.size = size;
    this.fps = info.fps!;
    this.buf = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-i', file, '-vf', `scale=${size}:${size}:flags=area`, '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'],
      { maxBuffer: 1 << 30 },
    );
    this.frameCount = Math.floor(this.buf.length / (size * size * 4));
    this.duration = this.frameCount / this.fps;
  }
  async getFrames(idx: number[]): Promise<RgbaFrame[]> {
    const fsz = this.size * this.size * 4;
    return idx.map((i) => {
      const k = Math.max(0, Math.min(this.frameCount - 1, i));
      const data = new Uint8ClampedArray(this.buf.buffer, this.buf.byteOffset + k * fsz, fsz).slice();
      return { frameIndex: k, time: k / this.fps, size: this.size, data };
    });
  }
}

export function decodeAudio(file: string, sampleRate = 22050): AudioInput {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', '-'], {
    maxBuffer: 1 << 30,
  });
  const samples = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  return { sampleRate, samples };
}

/**
 * FFmpeg.wasm integration (single-threaded core, self-hosted under <base>/ffmpeg/).
 * Input files are mounted with WORKERFS so large files are read lazily, not copied into memory.
 */
import { FFmpeg } from '@ffmpeg/ffmpeg';

let instance: Promise<FFmpeg> | null = null;

/**
 * Fetches a file once (streamed, with progress) and returns a blob: URL.
 * Not using @ffmpeg/util's toBlobURL: with gzip/br transfer encoding (GitHub Pages) Content-Length is the
 * compressed size, which that helper treats as an error and then re-reads an already consumed body.
 */
async function blobUrlWithProgress(url: string, type: string, onProgress?: (fraction: number) => void): Promise<string> {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to download ${url}: HTTP ${resp.status}`);
  const encoded = !!resp.headers.get('content-encoding');
  const total = encoded ? 0 : Number(resp.headers.get('content-length') ?? 0);
  const expected = total || 32 * 1024 * 1024; // approximate size of the uncompressed core when unknown
  const reader = resp.body?.getReader();
  if (!reader) return URL.createObjectURL(new Blob([await resp.arrayBuffer()], { type }));
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress?.(Math.min(0.99, received / expected));
  }
  onProgress?.(1);
  return URL.createObjectURL(new Blob(chunks as unknown as ConstructorParameters<typeof Blob>[0], { type }));
}
let busy = false;

export type LoadProgress = (fraction: number, label: string) => void;

export function ffmpegLoaded(): boolean {
  return instance !== null;
}

export async function getFFmpeg(onLoad?: LoadProgress): Promise<FFmpeg> {
  if (!instance) {
    instance = (async () => {
      const base = `${import.meta.env.BASE_URL}ffmpeg/`;
      const ff = new FFmpeg();
      onLoad?.(0.05, 'Downloading FFmpeg core (≈32 MB, cached after first use)');
      const coreURL = await blobUrlWithProgress(`${base}ffmpeg-core.js`, 'text/javascript');
      const wasmURL = await blobUrlWithProgress(`${base}ffmpeg-core.wasm`, 'application/wasm', (f) =>
        onLoad?.(0.05 + 0.85 * f, 'Downloading FFmpeg core'),
      );
      onLoad?.(0.92, 'Starting FFmpeg');
      await ff.load({ coreURL, wasmURL });
      onLoad?.(1, 'FFmpeg ready');
      return ff;
    })();
    instance.catch(() => (instance = null));
  }
  return instance;
}

function safeName(file: File): File {
  const ext = (file.name.match(/\.[a-z0-9]{1,5}$/i)?.[0] ?? '.bin').toLowerCase();
  return new File([file], `input${ext}`, { type: file.type });
}

async function withInput<T>(ff: FFmpeg, file: File, fn: (path: string) => Promise<T>): Promise<T> {
  if (busy) throw new Error('FFmpeg is busy with another task');
  busy = true;
  const f = safeName(file);
  const dir = '/in';
  try {
    try {
      await ff.createDir(dir);
    } catch {
      /* exists */
    }
    await ff.mount('WORKERFS' as never, { files: [f] }, dir);
    try {
      return await fn(`${dir}/${f.name}`);
    } finally {
      await ff.unmount(dir).catch(() => undefined);
    }
  } finally {
    busy = false;
  }
}

/** Extracts mono float PCM (used when Web Audio cannot decode a container, e.g. some MKV). */
export async function extractAudioWithFfmpeg(file: File, rate: number, onProgress?: (f: number) => void): Promise<Float32Array | null> {
  const ff = await getFFmpeg((f) => onProgress?.(f * 0.5));
  return withInput(ff, file, async (input) => {
    const out = 'audio.f32';
    const handler = ({ progress }: { progress: number }) => onProgress?.(0.5 + 0.5 * Math.min(1, Math.max(0, progress)));
    ff.on('progress', handler);
    try {
      const code = await ff.exec(['-i', input, '-vn', '-ac', '1', '-ar', String(rate), '-t', '3600', '-f', 'f32le', out]);
      if (code !== 0) return null;
      const data = (await ff.readFile(out)) as Uint8Array;
      await ff.deleteFile(out);
      return new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    } finally {
      ff.off('progress', handler);
    }
  });
}

export interface ExportSpec {
  format: 'mp4' | 'webm' | 'wav' | 'mp3';
  includeVideo: boolean;
  includeAudio: boolean;
  /** Video boundaries in frames (exclusive end) — frame-accurate trimming. */
  startFrame?: number;
  endFrame?: number;
  fps?: number;
  /** Audio boundaries in seconds (may differ from video). */
  audioStart?: number;
  audioEnd?: number;
  /** 'accurate' re-encodes (frame/sample exact); 'copy' is keyframe-aligned stream copy (fast). */
  mode: 'accurate' | 'copy';
  repeat: number;
  videoCrossfadeFrames: number;
  audioCrossfadeMs: number;
  maxHeight: number;
  baseName: string;
}

export interface ExportResult {
  blob: Blob;
  fileName: string;
  /** Measured by decoding the produced file with FFmpeg. */
  validation: { durationSec: number | null; frames: number | null; expectedFrames: number | null; ok: boolean; log: string };
  command: string[];
}

function parseTime(s: string): number {
  const m = s.match(/(\d+):(\d+):(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
}

export function buildExportArgs(spec: ExportSpec, input: string, out: string): string[] {
  const args: string[] = [];
  const fps = spec.fps ?? 30;
  const vS = spec.startFrame ?? 0;
  const vE = spec.endFrame ?? 0;
  const aS = spec.audioStart ?? vS / fps;
  const aE = spec.audioEnd ?? vE / fps;
  if (spec.mode === 'copy') {
    const s = spec.includeVideo ? vS / fps : aS;
    const e = spec.includeVideo ? vE / fps : aE;
    args.push('-ss', s.toFixed(6), '-to', e.toFixed(6), '-i', input);
    if (!spec.includeVideo) args.push('-vn');
    if (!spec.includeAudio) args.push('-an');
    if (spec.format === 'wav') args.push('-c:a', 'pcm_s16le');
    else if (spec.format === 'mp3') args.push('-c:a', 'libmp3lame', '-q:a', '2');
    else args.push('-c', 'copy');
    args.push('-avoid_negative_ts', 'make_zero', out);
    return args;
  }
  args.push('-i', input);
  const fc: string[] = [];
  let vOut = '';
  let aOut = '';
  if (spec.includeVideo) {
    const K = Math.max(0, Math.min(spec.videoCrossfadeFrames, Math.floor((vE - vS) / 2)));
    const scale = spec.maxHeight > 0 ? `,scale=-2:'min(ih,${spec.maxHeight})'` : '';
    if (K > 0) {
      fc.push(`[0:v]split=2[vm0][vt0]`);
      fc.push(`[vm0]trim=start_frame=${vS}:end_frame=${vE},setpts=PTS-STARTPTS${scale},format=yuv420p,fps=${fps.toFixed(6)}[vm]`);
      fc.push(`[vt0]trim=start_frame=${vE}:end_frame=${vE + K},setpts=PTS-STARTPTS${scale},format=yuv420p,fps=${fps.toFixed(6)}[vt]`);
      fc.push(`[vt][vm]xfade=transition=fade:duration=${(K / fps).toFixed(6)}:offset=0[vx]`);
      vOut = '[vx]';
    } else {
      fc.push(`[0:v]trim=start_frame=${vS}:end_frame=${vE},setpts=PTS-STARTPTS${scale},format=yuv420p[vx]`);
      vOut = '[vx]';
    }
  }
  if (spec.includeAudio) {
    const X = Math.max(0, Math.min(spec.audioCrossfadeMs / 1000, (aE - aS) / 2));
    if (X > 0) {
      fc.push(`[0:a]asplit=2[am0][at0]`);
      fc.push(`[am0]atrim=start=${aS.toFixed(6)}:end=${aE.toFixed(6)},asetpts=PTS-STARTPTS[am]`);
      fc.push(`[at0]atrim=start=${aE.toFixed(6)}:end=${(aE + X).toFixed(6)},asetpts=PTS-STARTPTS[at]`);
      fc.push(`[at][am]acrossfade=d=${X.toFixed(6)}:c1=qsin:c2=qsin[ax]`);
    } else {
      fc.push(`[0:a]atrim=start=${aS.toFixed(6)}:end=${aE.toFixed(6)},asetpts=PTS-STARTPTS[ax]`);
    }
    aOut = '[ax]';
  }
  args.push('-filter_complex', fc.join(';'));
  if (vOut) args.push('-map', vOut);
  if (aOut) args.push('-map', aOut);
  if (vOut) {
    if (spec.format === 'webm') args.push('-c:v', 'libvpx', '-b:v', '4M', '-deadline', 'realtime', '-cpu-used', '8', '-auto-alt-ref', '0');
    else args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p');
  }
  if (aOut) {
    if (spec.format === 'webm') args.push('-c:a', 'libopus', '-b:a', '160k');
    else if (spec.format === 'mp3') args.push('-c:a', 'libmp3lame', '-q:a', '2');
    else if (spec.format === 'wav') args.push('-c:a', 'pcm_s16le');
    else args.push('-c:a', 'aac', '-b:a', '192k');
  }
  if (spec.format === 'mp4') args.push('-movflags', '+faststart');
  args.push(out);
  return args;
}

export async function exportWithFfmpeg(
  file: File,
  spec: ExportSpec,
  onProgress: (f: number, label: string) => void,
  signal?: AbortSignal,
): Promise<ExportResult> {
  const ff = await getFFmpeg((f, l) => onProgress(f * 0.2, l));
  const out = `out.${spec.format}`;
  return withInput(ff, file, async (input) => {
    const args = buildExportArgs(spec, input, out);
    const handler = ({ progress }: { progress: number }) => onProgress(0.2 + 0.6 * Math.min(1, Math.max(0, progress)), 'Encoding');
    let log = '';
    const logH = ({ message }: { message: string }) => {
      log += message + '\n';
      if (log.length > 20000) log = log.slice(-10000);
    };
    ff.on('progress', handler);
    ff.on('log', logH);
    const onAbort = () => ff.terminate();
    signal?.addEventListener('abort', onAbort);
    try {
      const code = await ff.exec(args);
      if (code !== 0) throw new Error(`FFmpeg exited with code ${code}\n${log.slice(-1500)}`);
      let finalName = out;
      if (spec.repeat > 1) {
        onProgress(0.82, `Repeating loop ×${spec.repeat} (stream copy)`);
        const list = Array.from({ length: spec.repeat }, () => `file '${out}'`).join('\n');
        await ff.writeFile('list.txt', list);
        const rep = `rep.${spec.format}`;
        const c2 = await ff.exec(['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', rep]);
        if (c2 !== 0) throw new Error('Repeat (concat) failed');
        await ff.deleteFile(out);
        finalName = rep;
      }
      onProgress(0.88, 'Validating output (full decode)');
      log = '';
      await ff.exec(['-i', finalName, '-f', 'null', '-']);
      const durM = log.match(/Duration: (\d+:\d+:\d+\.\d+)/);
      const frameMs = [...log.matchAll(/frame=\s*(\d+)/g)];
      const frames = frameMs.length ? Number(frameMs[frameMs.length - 1][1]) : null;
      const durationSec = durM ? parseTime(durM[1]) : null;
      const expectedFrames = spec.includeVideo && spec.mode === 'accurate' ? (spec.endFrame! - spec.startFrame!) * spec.repeat : null;
      const data = (await ff.readFile(finalName)) as Uint8Array;
      await ff.deleteFile(finalName).catch(() => undefined);
      const mime = spec.format === 'mp4' ? 'video/mp4' : spec.format === 'webm' ? 'video/webm' : spec.format === 'mp3' ? 'audio/mpeg' : 'audio/wav';
      const ok = data.byteLength > 0 && (expectedFrames === null || frames === expectedFrames);
      onProgress(1, 'Done');
      return {
        blob: new Blob([data.slice().buffer], { type: mime }),
        fileName: `${spec.baseName}.${spec.format}`,
        validation: { durationSec, frames, expectedFrames, ok, log: log.slice(-1200) },
        command: args,
      };
    } finally {
      ff.off('progress', handler);
      ff.off('log', logH);
      signal?.removeEventListener('abort', onAbort);
    }
  });
}

/** Called after terminate() (cancel) so the next use reloads a fresh instance. */
export function resetFFmpeg(): void {
  instance = null;
  busy = false;
}

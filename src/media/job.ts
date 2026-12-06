/**
 * Runs an analysis job: decodes audio, spins up the worker, serves frame requests from a
 * hidden <video>, forwards progress and supports cancellation.
 */
import type { AnalysisResult, AnalysisSettings, RgbaFrame } from '../engine/types';
import { BrowserFrameExtractor, decodeAudio, jobKeyFor, type DecodedAudio, type LoadedMedia } from './load';
import type { WorkerIn, WorkerOut } from '../worker/analysis.worker';
import { pruneFeatures } from '../storage/db';
import AnalysisWorker from '../worker/analysis.worker.ts?worker';
import { extractAudioWithFfmpeg } from './ffmpeg';

export interface JobProgress {
  stage: number;
  stageName: string;
  fraction: number;
  detail?: string;
}

export interface JobHandle {
  promise: Promise<{ result: AnalysisResult; audio: DecodedAudio | null; jobKey: string }>;
  cancel: () => void;
}

export function startAnalysis(media: LoadedMedia, settings: AnalysisSettings, onProgress: (p: JobProgress) => void): JobHandle {
  let worker: Worker | null = null;
  let extractor: BrowserFrameExtractor | null = null;
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    worker?.postMessage({ type: 'abort' } satisfies WorkerIn);
    setTimeout(() => worker?.terminate(), 200);
    extractor?.dispose();
  };
  const promise = (async () => {
    const { info } = media;
    onProgress({ stage: 0, stageName: 'Initial media analysis', fraction: 0.2, detail: 'Reading metadata' });
    let audio: DecodedAudio | null = null;
    const wantAudio = settings.mode !== 'video' && info.hasAudio;
    if (wantAudio) {
      onProgress({ stage: 1, stageName: 'Frame & audio extraction', fraction: 0, detail: 'Decoding audio (Web Audio)' });
      audio = await decodeAudio(media.file, info.duration, info.audioSampleRate);
      if (!audio) {
        onProgress({ stage: 1, stageName: 'Frame & audio extraction', fraction: 0, detail: 'Web Audio could not decode — extracting with FFmpeg.wasm' });
        try {
          const pcm = await extractAudioWithFfmpeg(media.file, 22050, (f) =>
            onProgress({ stage: 1, stageName: 'Frame & audio extraction', fraction: f * 0.5, detail: 'FFmpeg.wasm audio extraction' }),
          );
          if (pcm && pcm.length) {
            const ctx = new OfflineAudioContext(1, pcm.length, 22050);
            const buffer = ctx.createBuffer(1, pcm.length, 22050);
            buffer.copyToChannel(pcm as Float32Array<ArrayBuffer>, 0);
            audio = { buffer, mono: pcm, sampleRate: 22050 };
          }
        } catch {
          audio = null;
        }
      }
    }
    if (cancelled) throw new Error('aborted');
    const mediaInfo = { ...info, hasAudio: !!audio };
    const size = settings.analysisSize;
    const useVideo = settings.mode !== 'audio' && info.hasVideo && info.fps && info.frameCount;
    if (useVideo) extractor = new BrowserFrameExtractor(media.url, info.fps!, info.duration, size);
    const jobKey = jobKeyFor(media.file, `${size}|${info.fps}`);
    void pruneFeatures([jobKey]);
    worker = new AnalysisWorker();
    const w = worker;
    const result = await new Promise<AnalysisResult>((resolve, reject) => {
      w.onmessage = async (ev: MessageEvent<WorkerOut>) => {
        const m = ev.data;
        if (m.type === 'progress') onProgress({ stage: m.stage, stageName: m.stageName, fraction: m.fraction, detail: m.detail });
        else if (m.type === 'result') resolve(m.result);
        else if (m.type === 'error') reject(new Error(m.message));
        else if (m.type === 'getFrames') {
          try {
            const frames: RgbaFrame[] = await extractor!.getFrames(m.indices);
            w.postMessage({ type: 'frames', reqId: m.reqId, frames } satisfies WorkerIn, frames.map((f) => f.data.buffer));
          } catch (e) {
            w.postMessage({ type: 'framesError', reqId: m.reqId, message: e instanceof Error ? e.message : String(e) } satisfies WorkerIn);
          }
        }
      };
      w.onerror = (e) => reject(new Error(e.message || 'Worker failed'));
      const samples = audio ? audio.mono.slice() : null;
      const msg: WorkerIn = {
        type: 'start',
        media: mediaInfo,
        settings,
        fpsSource: media.fpsSource,
        video: useVideo ? { fps: info.fps!, frameCount: info.frameCount!, duration: info.duration, size } : null,
        audio: audio && samples ? { sampleRate: audio.sampleRate, samples } : null,
        jobKey,
      };
      w.postMessage(msg, samples ? [samples.buffer] : []);
    });
    extractor?.dispose();
    worker.terminate();
    return { result, audio, jobKey };
  })();
  promise.catch(() => {
    extractor?.dispose();
    worker?.terminate();
  });
  return { promise, cancel };
}

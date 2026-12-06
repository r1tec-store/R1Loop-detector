/// <reference lib="webworker" />
/**
 * Analysis worker: runs the whole deterministic pipeline off the main thread.
 * Frames are requested from the page (which owns the <video> decoder) via RPC.
 */
import { runPipeline } from '../engine/pipeline';
import type { AnalysisSettings, FpsSource, FrameSource, MediaInfo, RgbaFrame } from '../engine/types';
import { getFeatures, putFeatures } from '../storage/db';

export type WorkerIn =
  | {
      type: 'start';
      media: MediaInfo;
      settings: AnalysisSettings;
      fpsSource: FpsSource;
      video: { fps: number; frameCount: number; duration: number; size: number } | null;
      audio: { sampleRate: number; samples: Float32Array } | null;
      jobKey: string;
    }
  | { type: 'frames'; reqId: number; frames: RgbaFrame[] }
  | { type: 'framesError'; reqId: number; message: string }
  | { type: 'abort' };

export type WorkerOut =
  | { type: 'progress'; stage: number; stageName: string; fraction: number; detail?: string }
  | { type: 'getFrames'; reqId: number; indices: number[] }
  | { type: 'result'; result: import('../engine/types').AnalysisResult }
  | { type: 'error'; message: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;
let aborted = false;
let reqCounter = 0;
const pending = new Map<number, { resolve: (f: RgbaFrame[]) => void; reject: (e: Error) => void }>();

const post = (m: WorkerOut) => ctx.postMessage(m);

class ProxyFrameSource implements FrameSource {
  constructor(
    readonly fps: number,
    readonly frameCount: number,
    readonly duration: number,
    readonly size: number,
  ) {}
  getFrames(frameIndices: number[]): Promise<RgbaFrame[]> {
    const reqId = ++reqCounter;
    return new Promise((resolve, reject) => {
      pending.set(reqId, { resolve, reject });
      post({ type: 'getFrames', reqId, indices: frameIndices });
    });
  }
}

ctx.onmessage = async (ev: MessageEvent<WorkerIn>) => {
  const msg = ev.data;
  if (msg.type === 'abort') {
    aborted = true;
    for (const p of pending.values()) p.reject(new Error('aborted'));
    pending.clear();
    return;
  }
  if (msg.type === 'frames') {
    pending.get(msg.reqId)?.resolve(msg.frames);
    pending.delete(msg.reqId);
    return;
  }
  if (msg.type === 'framesError') {
    pending.get(msg.reqId)?.reject(new Error(msg.message));
    pending.delete(msg.reqId);
    return;
  }
  if (msg.type === 'start') {
    aborted = false;
    try {
      const frames = msg.video ? new ProxyFrameSource(msg.video.fps, msg.video.frameCount, msg.video.duration, msg.video.size) : undefined;
      let lastPost = 0;
      const result = await runPipeline({
        media: msg.media,
        settings: msg.settings,
        frames,
        fpsSource: msg.fpsSource,
        audio: msg.audio ?? undefined,
        shouldAbort: () => aborted,
        featureStore: {
          getMany: (idx) => getFeatures(msg.jobKey, idx),
          putMany: (list) => putFeatures(msg.jobKey, list),
        },
        progress: (stage, stageName, fraction, detail) => {
          const t = performance.now();
          if (t - lastPost > 80 || fraction >= 1) {
            lastPost = t;
            post({ type: 'progress', stage, stageName, fraction, detail });
          }
        },
      });
      post({ type: 'result', result });
    } catch (e) {
      post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }
};

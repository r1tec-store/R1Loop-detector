/**
 * Workspace session store (survives route changes within the tab).
 */
import { useSyncExternalStore } from 'react';
import type { AnalysisResult, LoopCandidate, Stream } from '../engine/types';
import type { DecodedAudio, LoadedMedia } from '../media/load';
import type { JobProgress } from '../media/job';

export type Phase = 'input' | 'loading' | 'analyzing' | 'results' | 'error';

export interface Session {
  phase: Phase;
  media: LoadedMedia | null;
  progress: JobProgress | null;
  stageStarted: number[];
  startedAt: number;
  finishedMs: number;
  result: AnalysisResult | null;
  audio: DecodedAudio | null;
  jobKey: string;
  selected: { stream: Stream; id: string } | null;
  checked: string[];
  error: string;
  fromCache: boolean;
  /** Current (edited) boundaries of the selected candidate: video frames [vs, ve), audio seconds [as, ae). */
  bounds: Bounds | null;
}

export interface Bounds {
  vs: number;
  ve: number;
  as: number;
  ae: number;
  locked: boolean;
}

const initial: Session = {
  phase: 'input',
  media: null,
  progress: null,
  stageStarted: [],
  startedAt: 0,
  finishedMs: 0,
  result: null,
  audio: null,
  jobKey: '',
  selected: null,
  checked: [],
  error: '',
  fromCache: false,
  bounds: null,
};

let state: Session = initial;
const subs = new Set<() => void>();

export function getSession(): Session {
  return state;
}

export function patchSession(p: Partial<Session>): void {
  state = { ...state, ...p };
  subs.forEach((s) => s());
}

export function resetSession(): void {
  if (state.media) URL.revokeObjectURL(state.media.url);
  state = initial;
  subs.forEach((s) => s());
}

export function useSession(): Session {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    () => state,
  );
}

export function allCandidates(r: AnalysisResult | null): LoopCandidate[] {
  return r ? [...r.combined, ...r.video, ...r.audio] : [];
}

export function findCandidate(r: AnalysisResult | null, sel: Session['selected']): LoopCandidate | null {
  if (!r || !sel) return null;
  return allCandidates(r).find((c) => c.id === sel.id && c.stream === sel.stream) ?? null;
}

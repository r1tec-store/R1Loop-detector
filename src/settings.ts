import { useSyncExternalStore } from 'react';
import { DEFAULT_SETTINGS, type AnalysisSettings } from './engine/types';

export interface AppSettings {
  analysis: AnalysisSettings;
  /** Optional separately hosted backend (yt-dlp downloads). Empty = disabled. */
  backendUrl: string;
  backendToken: string;
  exportMaxHeight: number;
  exportAudioCrossfadeMs: number;
  exportVideoCrossfadeFrames: number;
  keepHistory: boolean;
}

const KEY = 'r1ld.settings.v1';

const DEFAULTS: AppSettings = {
  analysis: { ...DEFAULT_SETTINGS },
  backendUrl: '',
  backendToken: '',
  exportMaxHeight: 0,
  exportAudioCrossfadeMs: 0,
  exportVideoCrossfadeFrames: 0,
  keepHistory: true,
};

function isLowPowerDevice(): boolean {
  const nav = navigator as Navigator & { deviceMemory?: number };
  return (nav.deviceMemory !== undefined && nav.deviceMemory <= 4) || (navigator.hardwareConcurrency ?? 8) <= 4 || /Android|iPhone|iPad/i.test(navigator.userAgent);
}

function load(): AppSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const p = JSON.parse(raw);
      return { ...DEFAULTS, ...p, analysis: { ...DEFAULTS.analysis, ...(p.analysis ?? {}) } };
    }
  } catch {
    /* ignore */
  }
  // adaptive defaults for mobile / low-memory devices
  if (typeof navigator !== 'undefined' && isLowPowerDevice()) {
    return { ...DEFAULTS, analysis: { ...DEFAULTS.analysis, maxVideoSamples: 800, analysisSize: 96 } };
  }
  return DEFAULTS;
}

let current = load();
const listeners = new Set<() => void>();

export function getSettings(): AppSettings {
  return current;
}

export function setSettings(patch: Partial<AppSettings>): void {
  current = { ...current, ...patch, analysis: { ...current.analysis, ...(patch.analysis ?? {}) } };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* ignore */
  }
  listeners.forEach((l) => l());
}

export function resetSettings(): void {
  localStorage.removeItem(KEY);
  current = load();
  listeners.forEach((l) => l());
}

export function useSettings(): AppSettings {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
}

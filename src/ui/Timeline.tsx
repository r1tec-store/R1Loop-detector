import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LoopCandidate } from '../engine/types';
import { fmtTime } from './format';

export type Handle = 'vs' | 've' | 'as' | 'ae';

interface Props {
  duration: number;
  fps: number | null;
  sampleRate: number | null;
  thumbs: { t: number; img: HTMLImageElement }[];
  mono: Float32Array | null;
  motion: { times: number[]; values: number[] };
  candidates: LoopCandidate[];
  selectedId: string | null;
  video: [number, number] | null; // seconds
  audio: [number, number] | null; // seconds
  occurrences: number[];
  playhead: number;
  activeHandle: Handle | null;
  onHandle: (h: Handle) => void;
  onChange: (h: Handle, t: number, commit: boolean) => void;
  onSeek: (t: number) => void;
}

const RULER = 22;
const THUMBS = 46;
const VLANE = 30;
const ALANE = 64;
const HANDLE_HIT = 12;

interface Peaks {
  block: number;
  min: Float32Array;
  max: Float32Array;
}

function buildPeaks(x: Float32Array, block: number): Peaks {
  const n = Math.ceil(x.length / block);
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let lo = 1;
    let hi = -1;
    const e = Math.min(x.length, (i + 1) * block);
    for (let k = i * block; k < e; k++) {
      const v = x[k];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[i] = lo;
    max[i] = hi;
  }
  return { block, min, max };
}

export default function Timeline(p: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(800);
  const [view, setView] = useState<[number, number]>([0, p.duration]);
  const drag = useRef<{ h: Handle | 'pan' | 'seek'; x0: number; v0: [number, number] } | null>(null);
  const hasV = !!p.fps && p.thumbs !== undefined && p.video !== null;
  const hasA = !!p.mono;
  const height = RULER + (hasV ? THUMBS + VLANE : 0) + (hasA ? ALANE : 0) + 6;
  const peaks = useMemo(() => (p.mono ? buildPeaks(p.mono, 256) : null), [p.mono]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const x2t = useCallback((x: number) => view[0] + (x / width) * (view[1] - view[0]), [view, width]);
  const t2x = useCallback((t: number) => ((t - view[0]) / (view[1] - view[0])) * width, [view, width]);

  const fitLoop = useCallback(() => {
    const r = p.video ?? p.audio;
    if (!r) return;
    const len = r[1] - r[0];
    const pad = Math.max(len * 0.25, 0.2);
    setView([Math.max(0, r[0] - pad), Math.min(p.duration, r[1] + pad)]);
  }, [p.video, p.audio, p.duration]);

  const zoom = useCallback(
    (factor: number, center?: number) => {
      setView(([a, b]) => {
        const c = center ?? (a + b) / 2;
        const minSpan = p.fps ? 8 / p.fps : 0.05;
        const span = Math.min(p.duration, Math.max(minSpan, (b - a) * factor));
        let na = c - (c - a) * (span / (b - a));
        na = Math.max(0, Math.min(p.duration - span, na));
        return [na, na + span];
      });
    },
    [p.duration, p.fps],
  );

  // draw
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(width * dpr);
    cv.height = Math.round(height * dpr);
    cv.style.height = `${height}px`;
    const g = cv.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, height);
    g.fillStyle = '#0f1218';
    g.fillRect(0, 0, width, height);
    const span = view[1] - view[0];
    // ruler
    const steps = [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
    const step = steps.find((s) => (s / span) * width >= 70) ?? 3600;
    g.fillStyle = '#8f98ab';
    g.font = '11px ui-monospace, monospace';
    g.strokeStyle = '#252b3b';
    for (let t = Math.ceil(view[0] / step) * step; t <= view[1]; t += step) {
      const x = t2x(t);
      g.beginPath();
      g.moveTo(x + 0.5, RULER - 6);
      g.lineTo(x + 0.5, height);
      g.stroke();
      g.fillText(fmtTime(t, step < 0.01 ? 3 : step < 1 ? 2 : 0), x + 3, 12);
    }
    // frame ticks when zoomed in
    if (p.fps && (1 / p.fps / span) * width > 6) {
      g.strokeStyle = '#323a4f';
      for (let f = Math.ceil(view[0] * p.fps); f / p.fps <= view[1]; f++) {
        const x = t2x(f / p.fps);
        g.beginPath();
        g.moveTo(x + 0.5, RULER - 3);
        g.lineTo(x + 0.5, RULER);
        g.stroke();
      }
    }
    let y = RULER;
    if (hasV) {
      // thumbnails
      const tw = (THUMBS * 16) / 9;
      for (let x = 0; x < width; x += tw) {
        const t = x2t(x + tw / 2);
        let best = p.thumbs[0];
        for (const th of p.thumbs) if (!best || Math.abs(th.t - t) < Math.abs(best.t - t)) best = th;
        if (best?.img.complete && best.img.naturalWidth) g.drawImage(best.img, x, y, tw - 1, THUMBS);
        else {
          g.fillStyle = '#141823';
          g.fillRect(x, y, tw - 1, THUMBS);
        }
      }
      y += THUMBS;
      // motion graph + video lane
      g.fillStyle = '#121620';
      g.fillRect(0, y, width, VLANE);
      const mv = p.motion.values;
      const maxM = Math.max(0.5, ...mv);
      g.strokeStyle = 'rgba(94,166,255,.45)';
      g.beginPath();
      p.motion.times.forEach((t, i) => {
        const x = t2x(t);
        const yy = y + VLANE - 2 - (mv[i] / maxM) * (VLANE - 6);
        if (i === 0) g.moveTo(x, yy);
        else g.lineTo(x, yy);
      });
      g.stroke();
      // other candidate spans (faint)
      for (const c of p.candidates) {
        if (c.stream === 'audio' || c.id === p.selectedId) continue;
        g.fillStyle = 'rgba(94,166,255,.10)';
        g.fillRect(t2x(c.spanStart), y + VLANE - 4, t2x(c.spanEnd) - t2x(c.spanStart), 3);
      }
      // occurrences
      g.fillStyle = 'rgba(180,140,255,.8)';
      for (const o of p.occurrences) g.fillRect(t2x(o) - 1, y, 2, 6);
      if (p.video) {
        const x0 = t2x(p.video[0]);
        const x1 = t2x(p.video[1]);
        g.fillStyle = 'rgba(94,166,255,.22)';
        g.fillRect(x0, y + 2, x1 - x0, VLANE - 4);
        drawHandle(g, x0, y, VLANE, '#5ea6ff', p.activeHandle === 'vs', 'S');
        drawHandle(g, x1, y, VLANE, '#5ea6ff', p.activeHandle === 've', 'E');
      }
      y += VLANE;
    }
    if (hasA && peaks && p.sampleRate) {
      g.fillStyle = '#0d1520';
      g.fillRect(0, y, width, ALANE);
      const mid = y + ALANE / 2;
      const sr = p.sampleRate;
      const mono = p.mono!;
      g.strokeStyle = 'rgba(47,214,176,.75)';
      g.beginPath();
      for (let x = 0; x < width; x++) {
        const s0 = Math.floor(x2t(x) * sr);
        const s1 = Math.max(s0 + 1, Math.floor(x2t(x + 1) * sr));
        let lo = 0;
        let hi = 0;
        if (s1 - s0 > peaks.block * 2) {
          for (let b = Math.floor(s0 / peaks.block); b < Math.min(peaks.min.length, Math.ceil(s1 / peaks.block)); b++) {
            if (peaks.min[b] < lo) lo = peaks.min[b];
            if (peaks.max[b] > hi) hi = peaks.max[b];
          }
        } else {
          for (let k = Math.max(0, s0); k < Math.min(mono.length, s1); k++) {
            if (mono[k] < lo) lo = mono[k];
            if (mono[k] > hi) hi = mono[k];
          }
        }
        g.moveTo(x + 0.5, mid - hi * (ALANE / 2 - 2));
        g.lineTo(x + 0.5, mid - lo * (ALANE / 2 - 2) + 0.5);
      }
      g.stroke();
      for (const c of p.candidates) {
        if (c.stream !== 'audio' || c.id === p.selectedId) continue;
        g.fillStyle = 'rgba(47,214,176,.10)';
        g.fillRect(t2x(c.spanStart), y + ALANE - 4, t2x(c.spanEnd) - t2x(c.spanStart), 3);
      }
      if (p.audio) {
        const x0 = t2x(p.audio[0]);
        const x1 = t2x(p.audio[1]);
        g.fillStyle = 'rgba(47,214,176,.16)';
        g.fillRect(x0, y + 2, x1 - x0, ALANE - 4);
        drawHandle(g, x0, y, ALANE, '#2fd6b0', p.activeHandle === 'as', 'S');
        drawHandle(g, x1, y, ALANE, '#2fd6b0', p.activeHandle === 'ae', 'E');
      }
      y += ALANE;
    }
    // playhead
    const px = t2x(p.playhead);
    if (px >= 0 && px <= width) {
      g.fillStyle = '#ffffff';
      g.fillRect(px - 0.5, RULER - 4, 1.5, height - RULER + 4);
    }
  }, [width, height, view, p, peaks, hasV, hasA, t2x, x2t]);

  const laneOf = (y: number): 'v' | 'a' | 'other' => {
    let top = RULER;
    if (hasV) {
      top += THUMBS;
      if (y >= top - THUMBS && y < top + VLANE) return 'v';
      top += VLANE;
    }
    if (hasA && y >= top && y < top + ALANE) return 'a';
    return 'other';
  };

  const pick = (x: number, y: number): Handle | null => {
    const lane = laneOf(y);
    const cands: [Handle, number][] = [];
    if ((lane === 'v' || !hasA) && p.video) cands.push(['vs', t2x(p.video[0])], ['ve', t2x(p.video[1])]);
    if ((lane === 'a' || !hasV) && p.audio) cands.push(['as', t2x(p.audio[0])], ['ae', t2x(p.audio[1])]);
    let best: Handle | null = null;
    let bd = HANDLE_HIT;
    for (const [h, hx] of cands) {
      const d = Math.abs(hx - x);
      if (d < bd) {
        bd = d;
        best = h;
      }
    }
    return best;
  };

  const snap = (h: Handle, t: number) => {
    t = Math.max(0, Math.min(p.duration, t));
    if ((h === 'vs' || h === 've') && p.fps) return Math.round(t * p.fps) / p.fps;
    if (p.sampleRate) return Math.round(t * p.sampleRate) / p.sampleRate;
    return t;
  };

  const onDown = (e: React.PointerEvent) => {
    const r = canvasRef.current!.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const h = pick(x, y);
    (e.target as Element).setPointerCapture(e.pointerId);
    if (h) {
      p.onHandle(h);
      drag.current = { h, x0: x, v0: view };
    } else if (e.shiftKey || e.button === 1) drag.current = { h: 'pan', x0: x, v0: view };
    else {
      drag.current = { h: 'seek', x0: x, v0: view };
      p.onSeek(x2t(x));
    }
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    const r = canvasRef.current!.getBoundingClientRect();
    const x = e.clientX - r.left;
    if (!d) {
      const h = pick(x, e.clientY - r.top);
      canvasRef.current!.style.cursor = h ? 'ew-resize' : 'pointer';
      return;
    }
    if (d.h === 'pan') {
      const dt = ((x - d.x0) / width) * (d.v0[1] - d.v0[0]);
      const span = d.v0[1] - d.v0[0];
      const a = Math.max(0, Math.min(p.duration - span, d.v0[0] - dt));
      setView([a, a + span]);
    } else if (d.h === 'seek') p.onSeek(x2t(x));
    else p.onChange(d.h, snap(d.h, x2t(x)), false);
  };
  const onUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (d && d.h !== 'pan' && d.h !== 'seek') {
      const r = canvasRef.current!.getBoundingClientRect();
      p.onChange(d.h, snap(d.h, x2t(e.clientX - r.left)), true);
    }
  };
  const onWheel = (e: React.WheelEvent) => {
    const r = canvasRef.current!.getBoundingClientRect();
    const t = x2t(e.clientX - r.left);
    if (e.shiftKey) {
      const span = view[1] - view[0];
      const a = Math.max(0, Math.min(p.duration - span, view[0] + (e.deltaY / 500) * span));
      setView([a, a + span]);
    } else zoom(e.deltaY > 0 ? 1.25 : 0.8, t);
  };

  return (
    <div className="timeline-wrap">
      <div className="tl-toolbar">
        <button className="btn sm" onClick={() => zoom(0.5)} aria-label="Zoom in">
          ＋
        </button>
        <button className="btn sm" onClick={() => zoom(2)} aria-label="Zoom out">
          －
        </button>
        <button className="btn sm" onClick={() => setView([0, p.duration])}>
          Fit all
        </button>
        <button className="btn sm" onClick={fitLoop}>
          Fit loop
        </button>
        <span className="tiny muted">
          {fmtTime(view[0], 2)} – {fmtTime(view[1], 2)} · drag handles · wheel = zoom · shift+drag = pan
        </span>
      </div>
      <div ref={wrapRef} onWheel={onWheel}>
        <canvas ref={canvasRef} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} data-testid="timeline" />
      </div>
    </div>
  );
}

function drawHandle(g: CanvasRenderingContext2D, x: number, y: number, h: number, color: string, active: boolean, label: string) {
  g.fillStyle = color;
  g.fillRect(x - 1, y, 2, h);
  g.beginPath();
  g.roundRect(x - 6, y + h / 2 - 9, 12, 18, 3);
  g.fillStyle = active ? '#ffffff' : color;
  g.fill();
  g.fillStyle = '#0a0c11';
  g.font = 'bold 9px system-ui';
  g.fillText(label, x - 3, y + h / 2 + 3);
}

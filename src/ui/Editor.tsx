import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LoopCandidate, SimilarityMetrics, VideoSeam, AudioSeam } from '../engine/types';
import { computeFrameFeatures, similarityMetrics, flowBetween, motionContinuity, videoSeamQuality } from '../engine/video/features';
import { measureAudioSeam } from '../engine/audio/detect';
import { patchSession, useSession, allCandidates, type Bounds } from './session';
import LoopPlayer, { type LoopPlayerHandle } from './LoopPlayer';
import Timeline, { type Handle } from './Timeline';
import { getExtractor, getThumbs } from './mediaCache';
import { fmtTime, num, parseTime } from './format';
import { ProvBadge } from './ResultsPanel';
import { useSettings, setSettings } from '../settings';

type Variant = 'edited' | 'optimized' | 'detected';

function boundsFor(c: LoopCandidate, variant: 'optimized' | 'detected', fps: number | null, hasAudio: boolean): Bounds {
  const start = variant === 'optimized' ? c.start : c.detected.start;
  const end = variant === 'optimized' ? c.end : c.detected.end;
  let vs = 0;
  let ve = 0;
  if (c.video) {
    vs = variant === 'optimized' ? c.video.startFrame : Math.round(c.detected.start * c.video.fps);
    ve = variant === 'optimized' ? c.video.endFrame : Math.round(c.detected.end * c.video.fps);
  } else if (fps) {
    vs = Math.round(start * fps);
    ve = Math.max(vs + 1, Math.round(end * fps));
  }
  let as = start;
  let ae = end;
  let locked = c.stream !== 'audio';
  if (c.audio && c.stream === 'audio') {
    as = variant === 'optimized' ? c.audio.startSample / c.audio.sampleRate : c.detected.start;
    ae = variant === 'optimized' ? c.audio.endSample / c.audio.sampleRate : c.detected.end;
    locked = false;
  } else if (fps) {
    as = vs / fps;
    ae = ve / fps;
  }
  if (!hasAudio) locked = false;
  return { vs, ve, as, ae, locked };
}

export default function Editor({ candidate: c }: { candidate: LoopCandidate }) {
  const s = useSession();
  const st = useSettings();
  const media = s.media!;
  const info = media.info;
  const fps = info.hasVideo && info.fps ? info.fps : null;
  const hasAudio = !!s.audio;
  const player = useRef<LoopPlayerHandle>(null);
  const [variant, setVariant] = useState<Variant>('optimized');
  const [hist, setHist] = useState<Bounds[]>(() => [boundsFor(c, 'optimized', fps, hasAudio)]);
  const [hi, setHi] = useState(0);
  const [live, setLive] = useState<Bounds | null>(null);
  const [handle, setHandle] = useState<Handle | null>(null);
  const [playhead, setPlayhead] = useState(c.start);
  const [playing, setPlaying] = useState(false);
  const [thumbs, setThumbs] = useState<{ t: number; img: HTMLImageElement }[]>([]);
  const edited = live ?? hist[hi];
  const shown: Bounds = variant === 'edited' ? edited : boundsFor(c, variant, fps, hasAudio);

  useEffect(() => {
    patchSession({ bounds: edited });
  }, [edited]);

  useEffect(() => {
    if (!fps) return;
    let alive = true;
    void getThumbs(media.url, fps, info.duration, 40, (l) => alive && setThumbs(l)).then((l) => alive && setThumbs(l));
    return () => {
      alive = false;
    };
  }, [media.url, fps, info.duration]);

  const commit = useCallback(
    (b: Bounds) => {
      const nh = [...hist.slice(0, hi + 1), b].slice(-100);
      setHist(nh);
      setHi(nh.length - 1);
      setLive(null);
      setVariant('edited');
    },
    [hist, hi],
  );

  const apply = useCallback(
    (h: Handle, t: number, base: Bounds): Bounds => {
      const b = { ...base };
      const minDur = 0.02;
      if (h === 'vs' && fps) b.vs = Math.min(Math.round(t * fps), b.ve - 1);
      if (h === 've' && fps) b.ve = Math.max(Math.round(t * fps), b.vs + 1);
      if (h === 'as') b.as = Math.min(t, b.ae - minDur);
      if (h === 'ae') b.ae = Math.max(t, b.as + minDur);
      if (b.locked && fps) {
        if (h === 'vs' || h === 've') {
          b.as = b.vs / fps;
          b.ae = b.ve / fps;
        } else {
          b.vs = Math.round(b.as * fps);
          b.ve = Math.max(b.vs + 1, Math.round(b.ae * fps));
          b.as = b.vs / fps;
          b.ae = b.ve / fps;
        }
      }
      b.vs = Math.max(0, b.vs);
      b.as = Math.max(0, b.as);
      if (info.frameCount) b.ve = Math.min(info.frameCount, b.ve);
      b.ae = Math.min(info.duration, b.ae);
      return b;
    },
    [fps, info.frameCount, info.duration],
  );

  const onChange = (h: Handle, t: number, done: boolean) => {
    const b = apply(h, t, hist[hi]);
    if (done) commit(b);
    else setLive(b);
  };

  const step = useCallback(
    (h: Handle, dir: number) => {
      const b = { ...edited };
      const sr = s.audio?.sampleRate ?? 48000;
      const cur = h === 'vs' ? b.vs / (fps ?? 1) : h === 've' ? b.ve / (fps ?? 1) : h === 'as' ? b.as : b.ae;
      const unit = h === 'vs' || h === 've' ? 1 / (fps ?? 30) : 1 / sr;
      commit(apply(h, cur + dir * unit, b));
    },
    [edited, fps, s.audio, apply, commit],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      if (e.key === ' ') {
        e.preventDefault();
        if (player.current?.isPlaying()) player.current.pause();
        else player.current?.play();
      } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && handle) {
        e.preventDefault();
        const dir = e.key === 'ArrowLeft' ? -1 : 1;
        const mult = e.shiftKey ? (handle === 'as' || handle === 'ae' ? 100 : 10) : 1;
        for (let i = 0; i < mult; i++) step(handle, dir);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) setHi((x) => Math.min(hist.length - 1, x + 1));
        else setHi((x) => Math.max(0, x - 1));
        setVariant('edited');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handle, step, hist.length]);

  const vRange: [number, number] | null = fps ? [shown.vs, shown.ve] : null;
  const aRange: [number, number] | null = hasAudio ? [shown.as, shown.ae] : null;
  const others = useMemo(() => allCandidates(s.result), [s.result]);
  const motion = useMemo(() => ({ times: s.result?.overview.videoTimes ?? [], values: s.result?.overview.videoMotion ?? [] }), [s.result]);

  return (
    <div className="col">
      <LoopPlayer
        ref={player}
        url={media.url}
        hasVideo={!!fps}
        fps={fps ?? 30}
        duration={info.duration}
        videoRange={vRange}
        audioRange={aRange}
        audioBuffer={s.audio?.buffer ?? null}
        audioCrossfadeMs={st.exportAudioCrossfadeMs}
        locked={shown.locked}
        onTime={setPlayhead}
        onPlayingChange={setPlaying}
        label={variant === 'edited' ? 'edited boundaries' : variant === 'optimized' ? 'optimised boundaries' : 'detected boundaries'}
      />
      <div className="row">
        <button className="btn primary" onClick={() => (playing ? player.current?.pause() : player.current?.play())} data-testid="play-loop">
          {playing ? '❚❚ Pause' : '▶ Play loop'}
        </button>
        <button className="btn" onClick={() => player.current?.play({ seamTest: true })} title="Starts 1.5 s before the end so you see/hear the wrap">
          ⟲ Seam test
        </button>
        <button className="btn ghost" onClick={() => player.current?.play({ normal: true })} title="Plays the source normally from the loop start (no wrap)">
          Source playback
        </button>
        <span className="spacer" />
        <div className="seg" aria-label="A/B comparison">
          {(['optimized', 'detected', 'edited'] as const).map((v) => (
            <button key={v} className={variant === v ? 'on' : ''} onClick={() => setVariant(v)}>
              {v === 'optimized' ? 'A · Optimised' : v === 'detected' ? 'B · Detected' : 'Edited'}
            </button>
          ))}
        </div>
      </div>
      <Timeline
        duration={info.duration}
        fps={fps}
        sampleRate={s.audio?.sampleRate ?? null}
        thumbs={thumbs}
        mono={s.audio?.mono ?? null}
        motion={motion}
        candidates={others}
        selectedId={c.id}
        video={vRange && fps ? [shown.vs / fps, shown.ve / fps] : null}
        audio={aRange}
        occurrences={c.occurrences}
        playhead={playhead}
        activeHandle={handle}
        onHandle={setHandle}
        onChange={onChange}
        onSeek={(t) => player.current?.seek(t)}
      />
      <BoundaryControls
        b={edited}
        fps={fps}
        hasAudio={hasAudio}
        sr={s.audio?.sampleRate ?? null}
        canUndo={hi > 0}
        canRedo={hi < hist.length - 1}
        undo={() => {
          setHi(hi - 1);
          setVariant('edited');
        }}
        redo={() => {
          setHi(hi + 1);
          setVariant('edited');
        }}
        reset={(v) => commit(boundsFor(c, v, fps, hasAudio))}
        set={(h, t) => commit(apply(h, t, edited))}
        step={step}
        setLocked={(l) => commit(l && fps ? { ...edited, locked: true, as: edited.vs / fps, ae: edited.ve / fps } : { ...edited, locked: l })}
        handle={handle}
        setHandle={setHandle}
      />
      <div className="row small">
        <label className="row" style={{ gap: 6 }}>
          Audio crossfade (preview &amp; export)
          <input
            className="input"
            style={{ width: 90 }}
            type="number"
            min={0}
            max={1000}
            step={5}
            value={st.exportAudioCrossfadeMs}
            onChange={(e) => setSettings({ exportAudioCrossfadeMs: Math.max(0, Math.min(1000, Number(e.target.value) || 0)) })}
          />
          ms
        </label>
      </div>
      <SeamInspector b={shown} />
      <CandidateMetrics c={c} />
    </div>
  );
}

function BoundaryControls(p: {
  b: Bounds;
  fps: number | null;
  hasAudio: boolean;
  sr: number | null;
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
  reset: (v: 'optimized' | 'detected') => void;
  set: (h: Handle, t: number) => void;
  step: (h: Handle, dir: number) => void;
  setLocked: (l: boolean) => void;
  handle: Handle | null;
  setHandle: (h: Handle) => void;
}) {
  const { b, fps } = p;
  const field = (h: Handle, label: string, value: number, unit: string) => (
    <div className={`col`} style={{ gap: 4 }} onClick={() => p.setHandle(h)}>
      <span className="tiny muted">
        {label} {p.handle === h && <span className="badge">active · ←/→</span>}
      </span>
      <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
        <button className="btn sm" onClick={() => p.step(h, -1)} aria-label={`${label} back one ${unit}`}>
          −1
        </button>
        <TimeInput value={value} fps={fps} onCommit={(t) => p.set(h, t)} />
        <button className="btn sm" onClick={() => p.step(h, 1)} aria-label={`${label} forward one ${unit}`}>
          +1
        </button>
      </div>
    </div>
  );
  return (
    <div className="card col">
      <div className="row">
        <h3 style={{ margin: 0 }}>Boundaries</h3>
        <span className="spacer" />
        <button className="btn sm" disabled={!p.canUndo} onClick={p.undo} title="Undo (Ctrl+Z)">
          ↶ Undo
        </button>
        <button className="btn sm" disabled={!p.canRedo} onClick={p.redo} title="Redo (Ctrl+Shift+Z)">
          ↷ Redo
        </button>
        <button className="btn sm" onClick={() => p.reset('optimized')}>
          Reset to optimised
        </button>
        <button className="btn sm" onClick={() => p.reset('detected')}>
          Reset to detected
        </button>
      </div>
      {fps && (
        <div className="grid2">
          {field('vs', `Video start · frame ${b.vs}`, b.vs / fps, 'frame')}
          {field('ve', `Video end (excl.) · frame ${b.ve}`, b.ve / fps, 'frame')}
        </div>
      )}
      {p.hasAudio && (
        <>
          <label className="row small" style={{ gap: 8 }}>
            <input type="checkbox" checked={b.locked} disabled={!fps} onChange={(e) => p.setLocked(e.target.checked)} /> Lock audio boundaries to video
          </label>
          {!b.locked && (
            <div className="grid2">
              {field('as', `Audio start${p.sr ? ` · sample ${Math.round(b.as * p.sr)}` : ''}`, b.as, 'sample')}
              {field('ae', `Audio end${p.sr ? ` · sample ${Math.round(b.ae * p.sr)}` : ''}`, b.ae, 'sample')}
            </div>
          )}
        </>
      )}
      <div className="tiny muted">
        Duration: video {fps ? `${b.ve - b.vs} frames = ${((b.ve - b.vs) / fps).toFixed(4)} s` : '—'}
        {p.hasAudio && ` · audio ${(b.ae - b.as).toFixed(5)} s`}
        {fps && p.hasAudio && !b.locked && ` · A/V start offset ${((b.as - b.vs / fps) * 1000).toFixed(1)} ms`}
      </div>
    </div>
  );
}

function TimeInput({ value, fps, onCommit }: { value: number; fps: number | null; onCommit: (t: number) => void }) {
  const [txt, setTxt] = useState(fmtTime(value, 4));
  useEffect(() => setTxt(fmtTime(value, 4)), [value]);
  return (
    <input
      className="input mono"
      style={{ minWidth: 0 }}
      value={txt}
      onChange={(e) => setTxt(e.target.value)}
      onBlur={() => {
        const t = parseTime(txt, fps ?? undefined);
        if (t !== null) onCommit(t);
        else setTxt(fmtTime(value, 4));
      }}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      aria-label="Timestamp (m:ss.mmm, seconds, or f<frame>)"
      title="m:ss.mmm, seconds, or f<frame number>"
    />
  );
}

function drawTo(canvas: HTMLCanvasElement | null, src: HTMLCanvasElement | ImageBitmap) {
  if (!canvas) return;
  canvas.width = src.width;
  canvas.height = src.height;
  canvas.getContext('2d')!.drawImage(src, 0, 0);
}

function SeamInspector({ b }: { b: Bounds }) {
  const s = useSession();
  const info = s.media!.info;
  const fps = info.hasVideo ? info.fps ?? null : null;
  const cLast = useRef<HTMLCanvasElement>(null);
  const cFirst = useRef<HTMLCanvasElement>(null);
  const cDiff = useRef<HTMLCanvasElement>(null);
  const [vSeam, setVSeam] = useState<VideoSeam | null>(null);
  const [busy, setBusy] = useState(false);
  const aSeam: AudioSeam | null = useMemo(() => {
    if (!s.audio) return null;
    const sr = s.audio.sampleRate;
    const st = Math.round(b.as * sr);
    const en = Math.round(b.ae * sr);
    if (en - st < 128) return null;
    return measureAudioSeam(s.audio.mono, sr, st, en);
  }, [s.audio, b.as, b.ae]);

  useEffect(() => {
    if (!fps || !s.media) return;
    let alive = true;
    const t = window.setTimeout(async () => {
      setBusy(true);
      try {
        const ex = getExtractor('seam', s.media!.url, fps, info.duration, 128);
        const fc = info.frameCount ?? Math.floor(info.duration * fps);
        const nextIdx = Math.min(fc - 1, b.ve);
        const [last, first, next] = await Promise.all([ex.still(b.ve - 1), ex.still(b.vs), ex.still(nextIdx)].map((p) => p));
        if (!alive) return;
        drawTo(cLast.current, last as HTMLCanvasElement);
        drawTo(cFirst.current, first as HTMLCanvasElement);
        // diff heatmap: |first - natural next|
        const fa = first as HTMLCanvasElement;
        const fb = next as HTMLCanvasElement;
        const w = fa.width;
        const h = fa.height;
        const da = fa.getContext('2d')!.getImageData(0, 0, w, h).data;
        const db = fb.getContext('2d')!.getImageData(0, 0, w, h).data;
        const cd = cDiff.current!;
        cd.width = w;
        cd.height = h;
        const g = cd.getContext('2d')!;
        const img = g.createImageData(w, h);
        for (let i = 0; i < da.length; i += 4) {
          const d = (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2])) / 3;
          const v = Math.min(255, d * 4);
          img.data[i] = v;
          img.data[i + 1] = v * 0.4;
          img.data[i + 2] = 255 - v;
          img.data[i + 3] = 255;
        }
        g.putImageData(img, 0, 0);
        // measured seam metrics from the engine
        const frames = await ex.getFrames([b.vs, b.ve - 1, nextIdx]);
        const [F0, FL, FN] = frames.map((f) => computeFrameFeatures(f));
        const sim: SimilarityMetrics = similarityMetrics(FN, F0);
        const motion = b.ve < fc ? motionContinuity(flowBetween(FL, F0), flowBetween(FL, FN)) : null;
        if (alive) setVSeam({ similarityToNatural: sim, motion, quality: videoSeamQuality(sim, motion) });
      } finally {
        if (alive) setBusy(false);
      }
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [b.vs, b.ve, fps, s.media, info.duration, info.frameCount]);

  return (
    <div className="card col">
      <div className="row">
        <h3 style={{ margin: 0 }}>Seam inspector</h3>
        <span className="spacer" />
        {busy && <span className="tiny muted">measuring…</span>}
      </div>
      {fps && (
        <div className="seam">
          <figure>
            <canvas ref={cLast} />
            <figcaption>Last frame · {b.ve - 1}</figcaption>
          </figure>
          <figure>
            <canvas ref={cFirst} />
            <figcaption>First frame · {b.vs} (plays next)</figcaption>
          </figure>
          <figure>
            <canvas ref={cDiff} />
            <figcaption>|first − natural next ({b.ve})|</figcaption>
          </figure>
        </div>
      )}
      <div className="grid2">
        {fps && (
          <table className="kv">
            <tbody>
              <tr>
                <td>Video seam quality</td>
                <td>{vSeam ? `${(vSeam.quality * 100).toFixed(1)} %` : '…'}</td>
              </tr>
              <tr>
                <td>SSIM (wrap vs natural)</td>
                <td>{num(vSeam?.similarityToNatural.ssim, 4)}</td>
              </tr>
              <tr>
                <td>NCC</td>
                <td>{num(vSeam?.similarityToNatural.ncc, 4)}</td>
              </tr>
              <tr>
                <td>Colour diff (0–255)</td>
                <td>{num(vSeam?.similarityToNatural.colorDiff, 2)}</td>
              </tr>
              <tr>
                <td>Brightness diff</td>
                <td>{num(vSeam?.similarityToNatural.brightnessDiff, 2)}</td>
              </tr>
              <tr>
                <td>Flow endpoint error</td>
                <td>{vSeam?.motion ? `${vSeam.motion.endpointError.toFixed(3)} px` : '—'}</td>
              </tr>
              <tr>
                <td>Motion direction cos</td>
                <td>{num(vSeam?.motion?.directionCosine, 3)}</td>
              </tr>
            </tbody>
          </table>
        )}
        {aSeam && (
          <table className="kv">
            <tbody>
              <tr>
                <td>Audio seam quality</td>
                <td>{(aSeam.quality * 100).toFixed(1)} %</td>
              </tr>
              <tr>
                <td>Waveform corr. across wrap</td>
                <td>{aSeam.seamCorrelation.toFixed(4)}</td>
              </tr>
              <tr>
                <td>Amplitude jump</td>
                <td>{aSeam.amplitudeJump.toFixed(5)}</td>
              </tr>
              <tr>
                <td>Natural step</td>
                <td>{aSeam.naturalStep.toFixed(5)}</td>
              </tr>
              <tr>
                <td>Slope mismatch</td>
                <td>{aSeam.slopeMismatch.toFixed(5)}</td>
              </tr>
              <tr>
                <td>Phase difference</td>
                <td>{aSeam.phaseDifference.toFixed(3)} rad</td>
              </tr>
              <tr>
                <td>Head/tail RMS diff</td>
                <td>{aSeam.rmsDiffDb.toFixed(2)} dB</td>
              </tr>
            </tbody>
          </table>
        )}
      </div>
      <p className="tiny faint" style={{ margin: 0 }}>
        Measured live on the boundaries shown (A/B variant). "Natural next" is what the source plays after the last frame; a seamless loop makes the first frame match it.
      </p>
    </div>
  );
}

function CandidateMetrics({ c }: { c: LoopCandidate }) {
  const v = c.video;
  const a = c.audio;
  const pv = c.provenance;
  return (
    <details className="card" open>
      <summary style={{ cursor: 'pointer', fontWeight: 650 }}>Measurements</summary>
      <div className="grid2" style={{ marginTop: 10 }}>
        <table className="kv">
          <tbody>
            <tr>
              <td>
                Start <ProvBadge p={pv.start} />
              </td>
              <td>{fmtTime(c.start, 4)}</td>
            </tr>
            <tr>
              <td>End</td>
              <td>{fmtTime(c.end, 4)}</td>
            </tr>
            <tr>
              <td>Duration</td>
              <td>{c.duration.toFixed(5)} s</td>
            </tr>
            <tr>
              <td>
                Period <ProvBadge p={pv.period} />
              </td>
              <td>{c.period.toFixed(5)} s</td>
            </tr>
            <tr>
              <td>Detected (pre-seam-opt.)</td>
              <td>
                {fmtTime(c.detected.start, 3)} → {fmtTime(c.detected.end, 3)}
              </td>
            </tr>
            <tr>
              <td>Coarse discovery</td>
              <td>
                {fmtTime(c.coarse.start, 2)} → {fmtTime(c.coarse.end, 2)}
              </td>
            </tr>
            <tr>
              <td>Repetitions / span</td>
              <td>
                {c.repetitions.toFixed(2)} · {fmtTime(c.spanStart, 2)}–{fmtTime(c.spanEnd, 2)}
              </td>
            </tr>
            <tr>
              <td>Occurrences</td>
              <td>{c.occurrences.slice(0, 8).map((o) => o.toFixed(2)).join(', ')}{c.occurrences.length > 8 ? ' …' : ''}</td>
            </tr>
            <tr>
              <td>Score</td>
              <td>{c.score.toFixed(3)}</td>
            </tr>
            {c.sync && (
              <>
                <tr>
                  <td>A/V sync offset</td>
                  <td>{(c.sync.offsetSeconds * 1000).toFixed(2)} ms</td>
                </tr>
                <tr>
                  <td>A/V period difference</td>
                  <td>{(c.sync.periodDifferenceSeconds * 1000).toFixed(3)} ms</td>
                </tr>
              </>
            )}
            {(c.relations.harmonicsMerged > 0 || c.relations.duplicatesMerged > 0) && (
              <tr>
                <td>Merged</td>
                <td>
                  {c.relations.harmonicsMerged} harmonics · {c.relations.duplicatesMerged} duplicates
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <table className="kv">
          <tbody>
            {v && (
              <>
                <tr>
                  <td>
                    Frame rate <ProvBadge p={pv.fps} />
                  </td>
                  <td>
                    {v.fps.toFixed(3)} ({v.fpsSource})
                  </td>
                </tr>
                <tr>
                  <td>Frames</td>
                  <td>
                    {v.startFrame} → {v.endFrame} ({v.frameCount})
                  </td>
                </tr>
                <tr>
                  <td>Repeat SSIM / NCC</td>
                  <td>
                    {v.repeatSimilarity.ssim.toFixed(4)} / {v.repeatSimilarity.ncc.toFixed(4)}
                  </td>
                </tr>
                <tr>
                  <td>pHash / dHash dist.</td>
                  <td>
                    {v.repeatSimilarity.phashDistance.toFixed(1)} / {v.repeatSimilarity.dhashDistance.toFixed(1)} bits
                  </td>
                </tr>
                <tr>
                  <td>HSV hist. distance</td>
                  <td>{v.repeatSimilarity.histDistance.toFixed(4)}</td>
                </tr>
                <tr>
                  <td>Motion similarity</td>
                  <td>{v.motionSimilarity.toFixed(4)}</td>
                </tr>
                <tr>
                  <td>Verified checkpoints</td>
                  <td>{(v.verifiedRatio * 100).toFixed(0)} %</td>
                </tr>
                <tr>
                  <td>Period distinctiveness</td>
                  <td>{v.periodDistinctiveness.toFixed(1)}×</td>
                </tr>
                <tr>
                  <td>Seam quality detected → optimised</td>
                  <td>
                    {(v.seamAtDetected.quality * 100).toFixed(1)} → {(v.seam.quality * 100).toFixed(1)} %
                  </td>
                </tr>
              </>
            )}
            {a && (
              <>
                <tr>
                  <td>Audio samples</td>
                  <td>
                    {a.startSample} → {a.endSample} @ {a.sampleRate} Hz
                  </td>
                </tr>
                <tr>
                  <td>Period (samples)</td>
                  <td>{a.periodSamples.toFixed(3)}</td>
                </tr>
                <tr>
                  <td>Waveform NCC</td>
                  <td>{a.waveformNcc.toFixed(4)}</td>
                </tr>
                <tr>
                  <td>Spectral (mel) similarity</td>
                  <td>{a.spectralSimilarity.toFixed(4)}</td>
                </tr>
                <tr>
                  <td>Fingerprint BER</td>
                  <td>{a.fingerprintBer.toFixed(4)}</td>
                </tr>
                <tr>
                  <td>Gain difference</td>
                  <td>{a.gainDifferenceDb.toFixed(2)} dB</td>
                </tr>
                <tr>
                  <td>Verified checkpoints</td>
                  <td>{(a.verifiedRatio * 100).toFixed(0)} %</td>
                </tr>
                <tr>
                  <td>Audio seam detected → optimised</td>
                  <td>
                    {(a.seamAtDetected.quality * 100).toFixed(1)} → {(a.seam.quality * 100).toFixed(1)} %
                  </td>
                </tr>
              </>
            )}
          </tbody>
        </table>
      </div>
    </details>
  );
}

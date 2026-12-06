import { useRef } from 'react';
import { STAGES, type AnalysisSettings } from '../engine/types';
import { loadMedia, jobKeyFor, decodeAudio } from '../media/load';
import { startAnalysis, type JobHandle } from '../media/job';
import { addHistory, loadResult, saveResult } from '../storage/db';
import { getSettings, setSettings, useSettings } from '../settings';
import { getSession, patchSession, resetSession, useSession, findCandidate } from './session';
import InputPanel from './InputPanel';
import ResultsPanel from './ResultsPanel';
import Editor from './Editor';
import ExportPanel from './ExportPanel';
import { fmtBytes, fmtTime } from './format';

let job: JobHandle | null = null;

export async function openFile(file: File, opts: { reuseCache?: boolean } = {}): Promise<void> {
  const s = getSettings();
  resetSession();
  patchSession({ phase: 'loading', error: '' });
  try {
    const media = await loadMedia(file);
    patchSession({ media });
    const settings: AnalysisSettings = { ...s.analysis };
    if (!media.info.hasVideo && settings.mode !== 'audio') settings.mode = 'audio';
    const cacheKey = jobKeyFor(file, `${settings.analysisSize}|${media.info.fps}|${JSON.stringify(settings)}`);
    if (opts.reuseCache !== false) {
      const cached = await loadResult(cacheKey);
      if (cached) {
        const audio = settings.mode !== 'video' && media.info.hasAudio ? await decodeAudio(file, media.info.duration, media.info.audioSampleRate) : null;
        const first = cached.combined[0] ?? cached.video[0] ?? cached.audio[0];
        patchSession({
          phase: 'results',
          result: cached,
          audio,
          jobKey: cacheKey,
          fromCache: true,
          selected: first ? { stream: first.stream, id: first.id } : null,
        });
        return;
      }
    }
    runAnalysis(settings, cacheKey);
  } catch (e) {
    patchSession({ phase: 'error', error: e instanceof Error ? e.message : String(e) });
  }
}

function runAnalysis(settings: AnalysisSettings, cacheKey: string) {
  const media = getSession().media!;
  const startedAt = performance.now();
  patchSession({ phase: 'analyzing', startedAt, stageStarted: [startedAt], progress: null, fromCache: false });
  job = startAnalysis(media, settings, (p) => {
    const ss = [...getSession().stageStarted];
    if (ss[p.stage] === undefined) ss[p.stage] = performance.now();
    patchSession({ progress: p, stageStarted: ss });
  });
  job.promise
    .then(async ({ result, audio }) => {
      const ms = performance.now() - startedAt;
      const first = result.combined[0] ?? result.video[0] ?? result.audio[0];
      patchSession({
        phase: 'results',
        result,
        audio,
        jobKey: cacheKey,
        finishedMs: ms,
        selected: first ? { stream: first.stream, id: first.id } : null,
        checked: [],
      });
      await saveResult(cacheKey, result);
      if (getSettings().keepHistory) {
        await addHistory({
          id: `${Date.now()}`,
          jobKey: cacheKey,
          fileName: media.file.name,
          fileSize: media.file.size,
          date: Date.now(),
          mode: settings.mode,
          duration: media.info.duration,
          counts: { video: result.video.length, audio: result.audio.length, combined: result.combined.length },
          best: first ? { stream: first.stream, start: first.start, end: first.end, score: first.score } : undefined,
          ms,
        });
      }
    })
    .catch((e: Error) => {
      if (e.message === 'aborted') patchSession({ phase: 'input', progress: null });
      else patchSession({ phase: 'error', error: e.message });
    });
}

export function reanalyze() {
  const s = getSession();
  if (!s.media) return;
  const settings = { ...getSettings().analysis };
  if (!s.media.info.hasVideo) settings.mode = 'audio';
  runAnalysis(settings, jobKeyFor(s.media.file, `${settings.analysisSize}|${s.media.info.fps}|${JSON.stringify(settings)}`));
}

function ProcessingPanel() {
  const s = useSession();
  const p = s.progress;
  const elapsed = (performance.now() - s.startedAt) / 1000;
  return (
    <div className="card">
      <div className="row">
        <h3 style={{ margin: 0 }}>Processing</h3>
        <span className="spacer" />
        <span className="mono small muted">{elapsed.toFixed(1)} s</span>
        <button
          className="btn sm danger"
          onClick={() => {
            job?.cancel();
            patchSession({ phase: 'input', progress: null });
          }}
        >
          Cancel
        </button>
      </div>
      <p className="small muted" style={{ marginTop: 6 }}>
        {s.media?.file.name} · {fmtBytes(s.media?.file.size ?? 0)} · {fmtTime(s.media?.info.duration ?? 0, 2)}
      </p>
      <ul className="stage-list">
        {STAGES.map((name, i) => {
          const cur = p?.stage ?? 0;
          const cls = i < cur ? 'done' : i === cur ? 'active' : '';
          return (
            <li key={name} className={cls}>
              <span className="dot" />
              <span>
                {i + 1}. {name}
                {i === cur && p?.detail && <div className="tiny muted">{p.detail}</div>}
              </span>
              <span className="mono tiny">{i === cur && p ? `${Math.round(p.fraction * 100)}%` : i < cur ? '✓' : ''}</span>
            </li>
          );
        })}
      </ul>
      <div className="progress" style={{ marginTop: 12 }}>
        <div style={{ width: `${(((p?.stage ?? 0) + (p?.fraction ?? 0)) / STAGES.length) * 100}%` }} />
      </div>
      <p className="tiny faint" style={{ marginTop: 10 }}>
        All processing runs locally in a Web Worker. Frame fingerprints are cached so an interrupted job resumes where it stopped when you open the same file again.
      </p>
    </div>
  );
}

function ModeSettings({ disabled }: { disabled?: boolean }) {
  const st = useSettings();
  const a = st.analysis;
  const set = (p: Partial<AnalysisSettings>) => setSettings({ analysis: { ...a, ...p } });
  return (
    <div className="card col">
      <h3 style={{ margin: 0 }}>Detection mode</h3>
      <div className="seg" role="radiogroup" aria-label="Detection mode">
        {(['video', 'audio', 'combined'] as const).map((m) => (
          <button key={m} className={a.mode === m ? 'on' : ''} onClick={() => set({ mode: m })} disabled={disabled} role="radio" aria-checked={a.mode === m}>
            {m === 'video' ? 'Video' : m === 'audio' ? 'Audio' : 'Audio + Video'}
          </button>
        ))}
      </div>
      <p className="tiny muted" style={{ margin: 0 }}>
        {a.mode === 'video' && 'Visual repetitions only (appearance + motion).'}
        {a.mode === 'audio' && 'Audio repetitions only (fingerprints, spectra, waveform).'}
        {a.mode === 'combined' && 'Both streams independently, plus synchronized A/V candidates with measured offsets.'}
      </p>
      <label className="field">
        Analysis density — {a.maxVideoSamples} frame samples max
        <input type="range" min={300} max={3000} step={100} value={a.maxVideoSamples} disabled={disabled} onChange={(e) => set({ maxVideoSamples: Number(e.target.value) })} />
      </label>
      <label className="field">
        Sensitivity — {a.sensitivity.toFixed(2)} {a.sensitivity > 0.7 ? '(more candidates, more false positives)' : a.sensitivity < 0.3 ? '(strict)' : ''}
        <input type="range" min={0} max={1} step={0.05} value={a.sensitivity} disabled={disabled} onChange={(e) => set({ sensitivity: Number(e.target.value) })} />
      </label>
      <div className="grid2">
        <label className="field">
          Min loop (s)
          <input className="input" type="number" min={0.2} step={0.1} value={a.minLoopSeconds} disabled={disabled} onChange={(e) => set({ minLoopSeconds: Math.max(0.2, Number(e.target.value) || 1) })} />
        </label>
        <label className="field">
          Max loop (s, 0 = any)
          <input className="input" type="number" min={0} step={1} value={a.maxLoopSeconds} disabled={disabled} onChange={(e) => set({ maxLoopSeconds: Math.max(0, Number(e.target.value) || 0) })} />
        </label>
      </div>
    </div>
  );
}

export default function Workspace() {
  const s = useSession();
  const cand = findCandidate(s.result, s.selected);
  const topRef = useRef<HTMLDivElement>(null);

  if (s.phase === 'input' || s.phase === 'loading' || s.phase === 'error') {
    return (
      <div className="workspace">
        <div className="col">
          <InputPanel busy={s.phase === 'loading'} />
          {s.phase === 'error' && <div className="alert bad">⚠ {s.error}</div>}
        </div>
        <div className="col">
          <ModeSettings disabled={s.phase === 'loading'} />
        </div>
      </div>
    );
  }
  if (s.phase === 'analyzing') {
    return (
      <div className="workspace">
        <ProcessingPanel />
        <ModeSettings disabled />
      </div>
    );
  }
  // results
  return (
    <div className="workspace" ref={topRef}>
      <div className="col">
        <div className="row">
          <div className="grow">
            <div style={{ fontWeight: 650, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.media?.file.name}</div>
            <div className="tiny muted">
              {fmtTime(s.media?.info.duration ?? 0, 2)} · {s.media?.info.width ? `${s.media.info.width}×${s.media.info.height} · ` : ''}
              {s.media?.info.fps ? `${s.media.info.fps.toFixed(3)} fps (${s.media.fpsSource}) · ` : ''}
              {s.fromCache ? 'result loaded from local cache' : `analysed in ${(s.finishedMs / 1000).toFixed(1)} s`}
            </div>
          </div>
          <button className="btn sm" onClick={reanalyze}>
            Re-analyse
          </button>
          <button className="btn sm" onClick={() => resetSession()}>
            New file
          </button>
        </div>
        {cand ? <Editor key={`${cand.stream}-${cand.id}`} candidate={cand} /> : <NoLoops />}
      </div>
      <div className="col">
        <ResultsPanel />
        {s.media && <ExportPanel candidate={cand} />}
        <Diagnostics />
      </div>
    </div>
  );
}

function NoLoops() {
  const s = useSession();
  return (
    <div className="card">
      <h3>No repeating sequences found</h3>
      <p className="muted small">
        The engine did not measure any repetition that is both close and distinct from neighbouring time offsets. That is the correct answer for footage that never
        repeats or for static scenes. If you expect a loop, try increasing sensitivity or analysis density, or lowering the minimum loop length, then re-analyse.
      </p>
      {s.result?.diagnostics.notes.map((n) => (
        <div key={n} className="tiny faint">
          • {n}
        </div>
      ))}
    </div>
  );
}

function Diagnostics() {
  const s = useSession();
  const d = s.result?.diagnostics;
  if (!d) return null;
  return (
    <details className="card flat small">
      <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Diagnostics</summary>
      <table className="kv" style={{ marginTop: 8 }}>
        <tbody>
          <tr>
            <td>Video samples</td>
            <td>
              {d.videoSamples} @ {d.videoSampleFps.toFixed(2)}/s
            </td>
          </tr>
          <tr>
            <td>Audio fingerprint frames</td>
            <td>
              {d.audioFingerprintFrames} @ {d.audioFeatureRate.toFixed(1)}/s
            </td>
          </tr>
          {d.timings.map((t) => (
            <tr key={t.stage}>
              <td>{t.stage}</td>
              <td>{(t.ms / 1000).toFixed(2)} s</td>
            </tr>
          ))}
        </tbody>
      </table>
      {d.notes.map((n) => (
        <div key={n} className="tiny faint" style={{ marginTop: 6 }}>
          • {n}
        </div>
      ))}
    </details>
  );
}

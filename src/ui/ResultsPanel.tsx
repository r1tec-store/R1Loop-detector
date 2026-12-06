import { useState } from 'react';
import type { LoopCandidate, Stream } from '../engine/types';
import { patchSession, useSession } from './session';
import { fmtTime } from './format';

export function ProvBadge({ p }: { p?: 'measured' | 'estimated' }) {
  if (!p) return null;
  return <span className={`badge ${p === 'measured' ? 'meas' : 'est'}`}>{p}</span>;
}

function CandidateCard({ c, sel, checked }: { c: LoopCandidate; sel: boolean; checked: boolean }) {
  const s = useSession();
  return (
    <div
      className={`cand ${sel ? 'sel' : ''}`}
      onClick={() => patchSession({ selected: { stream: c.stream, id: c.id } })}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => e.key === 'Enter' && patchSession({ selected: { stream: c.stream, id: c.id } })}
      data-testid={`candidate-${c.id}`}
    >
      <div className="row" style={{ gap: 6 }}>
        <span className={`badge ${c.stream}`}>{c.stream}</span>
        <span className="badge">{c.kind === 'periodic' ? `loop ×${c.repetitions.toFixed(c.repetitions % 1 ? 2 : 0)}` : `repeats ${c.occurrences.length}×`}</span>
        {c.relations.nestedIn.length > 0 && <span className="badge warn">nested</span>}
        {c.relations.overlaps.length > 0 && <span className="badge">overlaps</span>}
        {c.sync && <span className="badge combined">offset {(c.sync.offsetSeconds * 1000).toFixed(1)} ms</span>}
        <span className="spacer" />
        <input
          type="checkbox"
          checked={checked}
          title="Select for batch export"
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => {
            const key = `${c.stream}:${c.id}`;
            patchSession({ checked: e.target.checked ? [...s.checked, key] : s.checked.filter((k) => k !== key) });
          }}
        />
      </div>
      <div className="t" style={{ marginTop: 8 }}>
        {fmtTime(c.start)} → {fmtTime(c.end)} <span className="muted">· {c.duration.toFixed(3)} s</span>
      </div>
      <div className="tiny muted">
        {c.video && `${c.video.frameCount} frames @ ${c.video.fps.toFixed(3)} fps · `}
        {c.audio && !c.video && `${c.audio.endSample - c.audio.startSample} samples @ ${c.audio.sampleRate} Hz · `}
        period {c.period.toFixed(c.video ? 3 : 5)} s
      </div>
      <div className="scorebar" title={`score ${c.score.toFixed(3)}`}>
        <div style={{ width: `${c.score * 100}%` }} />
      </div>
    </div>
  );
}

export default function ResultsPanel() {
  const s = useSession();
  const r = s.result!;
  const tabs: { k: Stream; list: LoopCandidate[] }[] = [
    { k: 'combined' as const, list: r.combined },
    { k: 'video' as const, list: r.video },
    { k: 'audio' as const, list: r.audio },
  ].filter((t) => t.list.length || (t.k === 'video' && r.settings.mode !== 'audio') || (t.k === 'audio' && r.settings.mode !== 'video'));
  const [tab, setTab] = useState<Stream>(s.selected?.stream ?? tabs[0]?.k ?? 'video');
  const cur = tabs.find((t) => t.k === tab) ?? tabs[0];
  return (
    <div className="card">
      <div className="row">
        <h3 style={{ margin: 0 }}>Detected loops</h3>
        <span className="spacer" />
        <span className="tiny muted">ranked by measured quality</span>
      </div>
      <div className="tabs" style={{ marginTop: 10 }}>
        {tabs.map((t) => (
          <button key={t.k} className={cur?.k === t.k ? 'on' : ''} onClick={() => setTab(t.k)}>
            {t.k === 'combined' ? 'Audio + Video' : t.k === 'video' ? 'Video' : 'Audio'} ({t.list.length})
          </button>
        ))}
      </div>
      <div className="col" style={{ gap: 8, maxHeight: 460, overflowY: 'auto' }}>
        {cur && cur.list.length === 0 && <div className="small muted">No {cur.k} loops measured.</div>}
        {cur?.list.map((c) => (
          <CandidateCard key={c.id} c={c} sel={s.selected?.id === c.id && s.selected.stream === c.stream} checked={s.checked.includes(`${c.stream}:${c.id}`)} />
        ))}
      </div>
    </div>
  );
}

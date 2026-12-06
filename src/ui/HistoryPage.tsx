import { useEffect, useRef, useState } from 'react';
import { deleteHistory, listHistory, type HistoryEntry } from '../storage/db';
import { fmtBytes, fmtTime } from './format';
import { go } from './router';
import { openFile } from './Workspace';

export default function HistoryPage() {
  const [list, setList] = useState<HistoryEntry[] | null>(null);
  const [reopen, setReopen] = useState<HistoryEntry | null>(null);
  const [msg, setMsg] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const refresh = () => void listHistory().then(setList);
  useEffect(refresh, []);

  return (
    <div>
      <h1>Processing history</h1>
      <p className="muted">
        Stored only in this browser (IndexedDB). Media files themselves are never stored — to reopen an analysis, pick the same file again and the cached result loads
        instantly.
      </p>
      {msg && <div className="alert warn">{msg}</div>}
      <input
        ref={input}
        type="file"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (!f || !reopen) return;
          if (f.name !== reopen.fileName || f.size !== reopen.fileSize) setMsg('That is a different file than the one in this history entry; it will be analysed fresh.');
          void openFile(f);
          go('app');
        }}
      />
      {list === null && <div className="muted">Loading…</div>}
      {list?.length === 0 && <div className="card muted">No analyses yet.</div>}
      {!!list?.length && (
        <div className="card" style={{ overflowX: 'auto' }}>
          <table className="data">
            <thead>
              <tr>
                <th>Date</th>
                <th>File</th>
                <th>Mode</th>
                <th>Loops (V / A / A+V)</th>
                <th>Best</th>
                <th>Time</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((h) => (
                <tr key={h.id}>
                  <td className="small">{new Date(h.date).toLocaleString()}</td>
                  <td>
                    <div style={{ fontWeight: 600 }}>{h.fileName}</div>
                    <div className="tiny muted">
                      {fmtBytes(h.fileSize)} · {fmtTime(h.duration, 1)}
                    </div>
                  </td>
                  <td className="small">{h.mode}</td>
                  <td className="mono small">
                    {h.counts.video} / {h.counts.audio} / {h.counts.combined}
                  </td>
                  <td className="mono small">{h.best ? `${h.best.stream} ${fmtTime(h.best.start, 2)}–${fmtTime(h.best.end, 2)}` : '—'}</td>
                  <td className="mono small">{(h.ms / 1000).toFixed(1)} s</td>
                  <td>
                    <div className="row" style={{ flexWrap: 'nowrap' }}>
                      <button
                        className="btn sm"
                        onClick={() => {
                          setReopen(h);
                          input.current?.click();
                        }}
                      >
                        Reopen…
                      </button>
                      <button
                        className="btn sm ghost"
                        onClick={async () => {
                          await deleteHistory(h.id);
                          refresh();
                        }}
                        aria-label="Delete entry"
                      >
                        ✕
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

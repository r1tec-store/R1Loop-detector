import { useEffect, useState } from 'react';
import { resetSettings, setSettings, useSettings } from '../settings';
import { clearAll, storageEstimate } from '../storage/db';
import { backendHealth } from '../media/url';
import { fmtBytes } from './format';

export default function SettingsPage() {
  const st = useSettings();
  const a = st.analysis;
  const [est, setEst] = useState<{ usage: number; quota: number } | null>(null);
  const [health, setHealth] = useState<string>('');
  useEffect(() => void storageEstimate().then(setEst), []);

  return (
    <div style={{ maxWidth: 820 }} className="col">
      <h1>Settings</h1>

      <div className="card col">
        <h3>Analysis</h3>
        <div className="grid2">
          <label className="field">
            Analysis resolution (frames are compared at this size)
            <select className="input" value={a.analysisSize} onChange={(e) => setSettings({ analysis: { ...a, analysisSize: Number(e.target.value) } })}>
              <option value={64}>64 × 64 — fastest, lowest memory (mobile)</option>
              <option value={96}>96 × 96 — balanced</option>
              <option value={128}>128 × 128 — default</option>
              <option value={192}>192 × 192 — highest detail</option>
            </select>
          </label>
          <label className="field">
            Max frame samples (memory / time budget)
            <input className="input" type="number" min={200} max={4000} step={100} value={a.maxVideoSamples} onChange={(e) => setSettings({ analysis: { ...a, maxVideoSamples: Math.max(200, Math.min(4000, Number(e.target.value) || 1500)) } })} />
          </label>
          <label className="field">
            Max candidates per stream
            <input className="input" type="number" min={1} max={30} value={a.maxCandidates} onChange={(e) => setSettings({ analysis: { ...a, maxCandidates: Math.max(1, Math.min(30, Number(e.target.value) || 8)) } })} />
          </label>
          <label className="field">
            Sensitivity ({a.sensitivity.toFixed(2)})
            <input type="range" min={0} max={1} step={0.05} value={a.sensitivity} onChange={(e) => setSettings({ analysis: { ...a, sensitivity: Number(e.target.value) } })} />
          </label>
        </div>
        <p className="tiny muted" style={{ margin: 0 }}>
          The similarity matrix needs samples² × 4 bytes (1500 samples ≈ 9 MB). On phones with ≤ 4 GB RAM the defaults are reduced automatically.
        </p>
      </div>

      <div className="card col">
        <h3>Optional download backend (yt-dlp)</h3>
        <p className="small muted" style={{ margin: 0 }}>
          GitHub Pages only serves static files, so URL downloads from platforms need a separately deployed server (see <code>server/</code> in the repository). Leave
          empty to keep the feature disabled. The backend only downloads media you confirm you are permitted to download and never bypasses DRM or access controls.
        </p>
        <label className="field">
          Backend URL
          <input className="input mono" placeholder="https://your-backend.example.com" value={st.backendUrl} onChange={(e) => setSettings({ backendUrl: e.target.value.trim() })} />
        </label>
        <label className="field">
          API token (if your backend requires one)
          <input className="input mono" type="password" autoComplete="off" value={st.backendToken} onChange={(e) => setSettings({ backendToken: e.target.value.trim() })} />
        </label>
        <div className="row">
          <button
            className="btn"
            disabled={!st.backendUrl}
            onClick={async () => {
              setHealth('Checking…');
              try {
                const h = await backendHealth(st.backendUrl, st.backendToken);
                setHealth(`✓ Connected · server ${h.version} · yt-dlp ${h.ytdlp} · ffmpeg ${h.ffmpeg ? 'available' : 'missing'}`);
              } catch (e) {
                setHealth(`✗ ${(e as Error).message}`);
              }
            }}
          >
            Test connection
          </button>
          <span className="small muted">{health}</span>
        </div>
      </div>

      <div className="card col">
        <h3>Storage</h3>
        <label className="row small">
          <input type="checkbox" checked={st.keepHistory} onChange={(e) => setSettings({ keepHistory: e.target.checked })} /> Keep processing history
        </label>
        <div className="small muted">{est ? `Using ${fmtBytes(est.usage)} of ${fmtBytes(est.quota)} available to this site.` : 'Storage estimate unavailable.'}</div>
        <div className="row">
          <button
            className="btn danger"
            onClick={async () => {
              await clearAll();
              setEst(await storageEstimate());
            }}
          >
            Clear cached fingerprints, results &amp; history
          </button>
          <button className="btn ghost" onClick={resetSettings}>
            Reset settings to defaults
          </button>
        </div>
      </div>
    </div>
  );
}

import { useRef, useState } from 'react';
import { ACCEPT } from '../media/load';
import { fetchDirect, isPlatformUrl, validateUrl, backendInfo, backendStart, backendJob, backendCancel, backendFile, type BackendInfo, type BackendJob } from '../media/url';
import { useSettings } from '../settings';
import { openFile } from './Workspace';
import { fmtBytes } from './format';
import { go } from './router';

export default function InputPanel({ busy }: { busy: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const [url, setUrl] = useState('');
  const [urlState, setUrlState] = useState<{ msg: string; kind: 'info' | 'bad' | 'warn' } | null>(null);
  const [dl, setDl] = useState<{ received: number; total: number } | null>(null);
  const [info, setInfo] = useState<BackendInfo | null>(null);
  const [fmt, setFmt] = useState('');
  const [rights, setRights] = useState(false);
  const [bjob, setBjob] = useState<BackendJob | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const st = useSettings();
  const backend = st.backendUrl.trim();

  const onFiles = (files: FileList | null) => {
    const f = files?.[0];
    if (f) void openFile(f);
  };

  const loadSample = async () => {
    setUrlState({ msg: 'Loading sample…', kind: 'info' });
    try {
      const res = await fetch(`${import.meta.env.BASE_URL}samples/demo-loop.mp4`);
      if (!res.ok) throw new Error(`Sample unavailable (${res.status})`);
      const blob = await res.blob();
      setUrlState(null);
      void openFile(new File([blob], 'demo-loop.mp4', { type: 'video/mp4', lastModified: 1 }));
    } catch (e) {
      setUrlState({ msg: (e as Error).message, kind: 'bad' });
    }
  };

  const fetchUrl = async () => {
    setInfo(null);
    setBjob(null);
    let u: URL;
    try {
      u = validateUrl(url);
    } catch (e) {
      setUrlState({ msg: (e as Error).message, kind: 'bad' });
      return;
    }
    if (isPlatformUrl(u)) {
      if (!backend) {
        setUrlState({
          kind: 'warn',
          msg: `${u.hostname} links need the optional download backend (yt-dlp), which cannot run on GitHub Pages. Configure a backend you deploy in Settings, or download the file yourself (if you are permitted to) and drop it here.`,
        });
        return;
      }
      setUrlState({ msg: 'Asking backend for available formats…', kind: 'info' });
      try {
        const i = await backendInfo(backend, st.backendToken, u.toString());
        setInfo(i);
        setFmt(i.formats[0]?.format_id ?? 'best');
        setUrlState(null);
      } catch (e) {
        setUrlState({ msg: `Backend: ${(e as Error).message}`, kind: 'bad' });
      }
      return;
    }
    const ac = new AbortController();
    abortRef.current = ac;
    setUrlState({ msg: 'Downloading in the browser…', kind: 'info' });
    try {
      const file = await fetchDirect(u, (received, total) => setDl({ received, total }), ac.signal);
      setDl(null);
      setUrlState(null);
      void openFile(file);
    } catch (e) {
      setDl(null);
      setUrlState({ msg: (e as Error).name === 'AbortError' ? 'Cancelled.' : (e as Error).message, kind: 'bad' });
    }
  };

  const startBackendDownload = async () => {
    if (!info) return;
    const container: 'mp4' | 'webm' = fmt.includes('webm') ? 'webm' : 'mp4';
    try {
      let j = await backendStart(backend, st.backendToken, url.trim(), fmt, container, rights);
      setBjob(j);
      while (j.status === 'queued' || j.status === 'downloading' || j.status === 'merging') {
        await new Promise((r) => setTimeout(r, 800));
        j = await backendJob(backend, st.backendToken, j.id);
        setBjob(j);
      }
      if (j.status !== 'done') throw new Error(j.error || `Download ${j.status}`);
      const ac = new AbortController();
      abortRef.current = ac;
      const file = await backendFile(backend, st.backendToken, j, (received, total) => setDl({ received, total }), ac.signal);
      setDl(null);
      void openFile(file);
    } catch (e) {
      setUrlState({ msg: (e as Error).message, kind: 'bad' });
    }
  };

  return (
    <div className="card col">
      <div
        className={`dropzone ${drag ? 'drag' : ''}`}
        onClick={() => !busy && inputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          if (!busy) onFiles(e.dataTransfer.files);
        }}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && inputRef.current?.click()}
        aria-label="Choose a video or audio file"
      >
        <div className="big">{busy ? 'Reading media…' : 'Drop a video or audio file'}</div>
        <div className="muted small">or tap to browse · MP4, MOV, WebM, MKV, MP3, WAV, M4A … · stays on your device</div>
        <input ref={inputRef} type="file" accept={ACCEPT} hidden onChange={(e) => onFiles(e.target.files)} data-testid="file-input" />
      </div>
      <div className="row">
        <button className="btn" onClick={loadSample} disabled={busy}>
          ▶ Try the demo clip
        </button>
        <span className="tiny faint">12 s synthetic flame + crackle loop with a known 4.0 s period</span>
      </div>
      <div className="sep" />
      <h3 style={{ margin: 0 }}>From a URL</h3>
      <div className="row">
        <input
          className="input grow"
          placeholder="https://example.com/video.mp4"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && fetchUrl()}
          inputMode="url"
          aria-label="Media URL"
        />
        <button className="btn" onClick={fetchUrl} disabled={busy || !url.trim()}>
          Fetch
        </button>
        {dl && (
          <button className="btn sm danger" onClick={() => abortRef.current?.abort()}>
            Cancel
          </button>
        )}
      </div>
      <p className="tiny muted" style={{ margin: 0 }}>
        Direct media links work when the host allows cross-origin access (CORS). Platform links (YouTube etc.) require the optional yt-dlp backend —{' '}
        {backend ? <span className="badge good">backend configured</span> : <a href="#/settings">not configured</a>}. Only fetch content you are permitted to download.
      </p>
      {dl && (
        <div>
          <div className="progress">
            <div style={{ width: dl.total ? `${(dl.received / dl.total) * 100}%` : '30%' }} />
          </div>
          <div className="tiny muted">
            {fmtBytes(dl.received)}
            {dl.total ? ` / ${fmtBytes(dl.total)}` : ''}
          </div>
        </div>
      )}
      {urlState && <div className={`alert ${urlState.kind === 'bad' ? 'bad' : urlState.kind === 'warn' ? 'warn' : ''}`}>{urlState.msg}</div>}
      {info && (
        <div className="card flat col">
          <div style={{ fontWeight: 600 }}>{info.title}</div>
          <label className="field">
            Format
            <select className="input" value={fmt} onChange={(e) => setFmt(e.target.value)}>
              {info.formats.map((f) => (
                <option key={f.format_id} value={f.format_id}>
                  {f.format_id} · {f.ext} · {f.resolution ?? 'audio'} {f.fps ? `${f.fps}fps` : ''} · {f.vcodec ?? '-'} / {f.acodec ?? '-'} {f.filesize ? `· ${fmtBytes(f.filesize)}` : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="row small">
            <input type="checkbox" checked={rights} onChange={(e) => setRights(e.target.checked)} /> I am permitted to download this content (owner, licence or platform terms allow
            it).
          </label>
          <div className="row">
            <button className="btn primary" disabled={!rights || (bjob !== null && !['done', 'error', 'cancelled'].includes(bjob.status))} onClick={startBackendDownload}>
              Download via backend
            </button>
            {bjob && ['queued', 'downloading', 'merging'].includes(bjob.status) && (
              <button className="btn sm danger" onClick={() => backendCancel(backend, st.backendToken, bjob.id)}>
                Cancel
              </button>
            )}
          </div>
          {bjob && (
            <div className="tiny muted">
              {bjob.status} · {Math.round(bjob.progress * 100)}% {bjob.speed ? `· ${fmtBytes(bjob.speed)}/s` : ''} {bjob.eta ? `· ETA ${bjob.eta}s` : ''}
            </div>
          )}
        </div>
      )}
      <button className="btn ghost sm" style={{ alignSelf: 'flex-start' }} onClick={() => go('docs')}>
        What can be detected? →
      </button>
    </div>
  );
}

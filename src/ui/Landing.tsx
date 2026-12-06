import type { ReactElement } from 'react';
import { go } from './router';

function HeroVisual() {
  // illustrative self-similarity matrix: diagonals = repetitions (static SVG, not data)
  const n = 24;
  const cells: ReactElement[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const lag = Math.abs(i - j);
      const v = lag === 0 ? 1 : lag % 8 === 0 ? 0.85 : 0.08 + 0.1 * ((i * 7 + j * 13) % 5) / 5;
      cells.push(<rect key={`${i}-${j}`} x={j * 10} y={i * 10} width={9.2} height={9.2} rx={1.5} fill={`rgba(139,108,255,${v})`} />);
    }
  }
  return (
    <div className="hero-visual">
      <div className="row small muted" style={{ marginBottom: 10 }}>
        <span className="badge video">video</span>
        <span className="badge audio">audio</span>
        <span>Self-similarity matrix — repeats appear as diagonals</span>
      </div>
      <svg viewBox="0 0 240 240" style={{ width: '100%', display: 'block' }} aria-label="Illustration of a self-similarity matrix">
        {cells}
      </svg>
      <div className="row small" style={{ marginTop: 12, justifyContent: 'space-between' }}>
        <span className="mono">period 8 · 3 repetitions</span>
        <span className="badge good">seam SSIM 0.99</span>
      </div>
    </div>
  );
}

const FEATURES = [
  { ico: '🎞️', t: 'Video loop detection', d: 'pHash / dHash / aHash fingerprints, HSV histograms, SSIM, Sobel texture and pyramidal Lucas–Kanade optical flow build a frame self-similarity matrix.' },
  { ico: '🌊', t: 'Motion-aware', d: 'Matches movement patterns — flames, rain, waves, smoke — not just still images. Repetitions must be distinct from neighbouring lags.' },
  { ico: '🎧', t: 'Audio loop detection', d: 'STFT, mel spectra, chroma, RMS, ZCR, spectral flux and Haitsma–Kalker fingerprints with lag voting; waveform cross-correlation to the sample.' },
  { ico: '🔗', t: 'Combined A/V', d: 'Video and audio are analysed independently, then paired with measured sync offsets. Independent loops are kept.' },
  { ico: '🎯', t: 'Frame-exact boundaries', d: 'Coarse discovery, then full-frame-rate sequence matching, boundary search and seam optimisation with measured continuity.' },
  { ico: '📦', t: 'Export with FFmpeg', d: 'MP4, WebM, WAV and MP3 via FFmpeg.wasm with frame-accurate trimming, optional crossfades and output validation.' },
];

export default function Landing() {
  return (
    <div>
      <section className="hero">
        <div>
          <span className="badge combined" style={{ marginBottom: 16 }}>
            No AI · runs in your browser · open source
          </span>
          <h1>
            Find the <span className="grad">perfect loop</span> in any video.
          </h1>
          <p className="lead">
            R1 Loop Detector automatically discovers repeating video and audio sequences, measures precise loop boundaries, previews them seamlessly and exports
            them — using deterministic computer vision and signal processing. Your media never leaves your device.
          </p>
          <div className="row" style={{ marginTop: 22 }}>
            <button className="btn primary lg" onClick={() => go('app')}>
              Open workspace
            </button>
            <button className="btn lg" onClick={() => go('docs')}>
              How it works
            </button>
          </div>
          <p className="small faint" style={{ marginTop: 16 }}>
            MP4 · MOV · WebM · MKV* · MP3 · WAV · M4A — Android Chrome, desktop Chrome, Edge, Firefox, Safari. Installable, no installation required.
          </p>
        </div>
        <HeroVisual />
      </section>

      <h2 className="section-title">What it does</h2>
      <div className="grid3">
        {FEATURES.map((f) => (
          <div className="feature" key={f.t}>
            <div className="ico">{f.ico}</div>
            <h3>{f.t}</h3>
            <p>{f.d}</p>
          </div>
        ))}
      </div>

      <h2 className="section-title">Three steps</h2>
      <div className="steps">
        <div>
          <b>Drop a file</b>
          <p className="muted small">Choose a local video or audio file (or a permitted direct URL). Pick video, audio or combined detection.</p>
        </div>
        <div>
          <b>Review candidates</b>
          <p className="muted small">Every loop comes with measured similarity, motion continuity and seam quality. Preview it looping, compare A/B, fine-tune boundaries.</p>
        </div>
        <div>
          <b>Export</b>
          <p className="muted small">Download the loop as MP4, WebM, WAV or MP3 — frame-accurate, optionally crossfaded, repeated N times.</p>
        </div>
      </div>

      <h2 className="section-title">Honest by design</h2>
      <div className="grid2">
        <div className="card flat">
          <h3>Measured, not guessed</h3>
          <p className="muted small">
            Every timestamp and score comes from decoded pixels, PCM samples or container metadata. Values that are estimates (e.g. an assumed frame rate) are
            labelled as such. There are no simulated results.
          </p>
        </div>
        <div className="card flat">
          <h3>Private &amp; local</h3>
          <p className="muted small">
            Analysis runs in Web Workers with WebAssembly FFmpeg. Nothing is uploaded. URL downloads (yt-dlp) are only available through an optional backend you
            deploy yourself, and only for content you are permitted to download.
          </p>
        </div>
      </div>
    </div>
  );
}

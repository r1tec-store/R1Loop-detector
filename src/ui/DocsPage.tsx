export default function DocsPage() {
  return (
    <div style={{ maxWidth: 860 }}>
      <h1>How R1 Loop Detector works</h1>
      <p className="muted">
        Everything below is implemented as deterministic algorithms in TypeScript running in your browser. There are no machine-learning models, no AI services and no
        server-side processing for local files.
      </p>

      <h2 className="section-title">Pipeline</h2>
      <ol className="muted">
        <li><b>Initial media analysis</b> — container metadata. For MP4/MOV the frame rate and frame count are read from the track's <code>stts</code> table; otherwise the frame interval is measured from presented frames (<code>requestVideoFrameCallback</code>).</li>
        <li><b>Frame &amp; audio extraction</b> — frames are decoded by seeking a hidden video element to the centre of each frame and drawing to a canvas at analysis resolution. Audio is decoded with Web Audio (FFmpeg.wasm fallback).</li>
        <li><b>Fingerprints</b> — per frame: pHash (32×32 DCT), dHash, aHash, brightness/contrast-normalised 32×32 and 8×8 luma, 16×4×4 HSV histogram, Sobel orientation histogram, 64×64 luma for SSIM and pyramidal Lucas–Kanade optical flow. Audio: Haitsma–Kalker 32-bit sub-fingerprints (33 log bands), log-mel, chroma, RMS, ZCR, spectral flux and centroid.</li>
        <li><b>Candidate discovery</b> — a frame self-similarity matrix is scanned along every diagonal (lag). A frame pair matches only if it is close in absolute terms <i>and</i> clearly closer than the same frame at neighbouring lags, so static or uniform content does not create false loops. Audio uses lag voting on fingerprint collisions plus bit-error-rate verification, and a mel self-similarity pass.</li>
        <li><b>Sequence comparison</b> — runs of matches are classified as periodic loops (contiguous repetition) or repeated segments; harmonics (2×, 3× the period) and transitive duplicates are merged.</li>
        <li><b>Motion continuity</b> — optical-flow fields of corresponding frames are compared between repetitions.</li>
        <li><b>Boundary refinement</b> — the period is re-measured at full frame rate by sequence matching; boundaries are searched frame by frame. Audio lag is refined by normalised waveform cross-correlation with parabolic sub-sample interpolation.</li>
        <li><b>Verification</b> — independent checkpoints across the repetition span must match.</li>
        <li><b>Results</b> — ranking from measured similarity, verification ratio, seam quality, motion similarity and distinctiveness.</li>
      </ol>

      <h2 className="section-title">Seamless loop optimisation</h2>
      <p className="muted">
        For a loop [start, end) the seam is judged by comparing what the loop plays after its last frame (the first frame) with what the source naturally plays
        (the frame at <code>end</code>): SSIM, NCC, colour and brightness difference, and optical-flow continuity (flow last→first vs last→next). Within a periodic
        loop every start is valid, so the engine tests alternatives and recommends the start with the best measured seam. Audio seams are scored by waveform
        correlation across the wrap, amplitude jump, slope mismatch, dominant-component phase difference and RMS difference, with optional zero-crossing snapping and
        equal-power crossfade. The original media is never modified; detected and optimised boundaries can be compared A/B.
      </p>

      <h2 className="section-title">Browser processing limitations</h2>
      <ul className="muted">
        <li><b>Frame access by seeking.</b> Browsers do not expose a frame-accurate decoder for every container, so frames are sampled by seeking. This is deterministic but slower than native decoding (roughly 15–60 frames/s depending on device and codec). Long videos are analysed with adaptive sampling, then refined at full frame rate around each candidate.</li>
        <li><b>Variable frame rate.</b> Frame numbers assume a constant frame rate. For MP4/MOV with variable frame durations, or other containers where the rate cannot be read, the rate is measured during playback; the result is labelled. Timestamps of VFR media are estimates.</li>
        <li><b>Containers &amp; codecs.</b> What can be decoded depends on the browser: H.264/VP8/VP9/AV1 in MP4/WebM are widely supported; MKV and HEVC depend on the browser and device. Audio that Web Audio cannot decode is extracted with FFmpeg.wasm.</li>
        <li><b>Memory.</b> Audio is decoded into memory at a duration-dependent rate (44.1 kHz ≤ 6 min, 22.05 kHz ≤ 20 min, 11.025 kHz beyond). Files above ~700 MB use FFmpeg.wasm for audio. The self-similarity matrix is bounded by the sample budget (Settings).</li>
        <li><b>FFmpeg.wasm</b> is single-threaded here (GitHub Pages cannot send the COOP/COEP headers required for multi-threading). Frame-accurate re-encoding of HD video is therefore slow; "fast copy" mode cuts on keyframes instead and is labelled as not frame-accurate. The core (≈32 MB) is downloaded once and cached.</li>
        <li><b>What counts as a loop.</b> The engine finds repetitions of content that actually recurs in the media (exact or near-exact: compression noise, brightness shifts, mild noise, volume changes). It does not invent loop points in footage that never repeats, and heavily varied re-performances (e.g. a musician playing a riff slightly differently each time) may only be found by the spectral pass, with estimated boundaries.</li>
        <li><b>Static scenes</b> are deliberately not reported as loops: when every frame looks the same there is no measurable repetition boundary.</li>
        <li><b>URL input.</b> Direct media URLs work when the host sends CORS headers. Platform URLs (e.g. YouTube) require the optional backend (yt-dlp) that you deploy separately — GitHub Pages cannot run it. Only download content you are permitted to download; DRM and access controls are never bypassed.</li>
      </ul>

      <h2 className="section-title">Privacy</h2>
      <p className="muted">Files are processed locally. Fingerprints and results are cached in your browser's IndexedDB (clear them in Settings). No analytics, no tracking, no uploads.</p>
    </div>
  );
}

# R1 Loop Detector

R1 Loop Detector is a website that finds repeating loops in videos and audio files. It works out exactly where each loop starts and ends, shows you the seam, lets you play the loop and adjust it, and exports a clean loop. **All analysis runs in your browser**: the media file never leaves your device.

**Live site:** https://r1tec-store.github.io/R1Loop-detector/ (deployed by GitHub Actions; see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md))

It does not use AI, machine learning, neural networks or LLMs. Every result comes from deterministic signal processing and computer vision, so the same file and settings always give the same result.

## Features

| Area | What it does |
|---|---|
| Video detection | Fingerprints each frame with pHash, dHash, aHash, normalized luma (NCC), an HSV histogram, an edge-orientation histogram, SSIM and pyramidal Lucas–Kanade optical flow. Builds a self-similarity matrix, finds loops along its diagonals, then refines each candidate at the full frame rate. |
| Audio detection | Resamples with a windowed-sinc filter, then runs an STFT, Haitsma–Kalker 32-bit fingerprints with lag voting, a mel self-similarity matrix and waveform cross-correlation with sub-sample refinement. Boundaries are sample-accurate and snapped to zero crossings. |
| Combined A/V | Pairs video and audio loops and reports the sync offset. You can keep audio and video boundaries locked or set them separately. |
| Loop types | Periodic loops (back-to-back repeats) and repeated segments that come back later. Detects several loops of different lengths, removes harmonics (2×, 3× the period) and merges duplicates. |
| Seam optimization | Searches nearby frames and samples for the best cut, and scores the seam with SSIM, a hash distance, a colour distance, motion continuity, audio correlation, amplitude jump and phase. |
| Editor | Canvas timeline with zoom and pan, draggable handles, frame stepping, undo/redo, keyboard shortcuts, and A/B switching between the detected, optimized and edited bounds. |
| Loop player | Two video elements swapped on `requestVideoFrameCallback`, plus a Web Audio loop with sample-accurate `loopStart`/`loopEnd`. |
| Export | FFmpeg.wasm (single-threaded, self-hosted) cuts frame-exact MP4 (H.264/AAC), WebM (VP8/Opus), WAV and MP3, with optional crossfades and repeats. Each output is decoded again to check its frame count. A pure-JS sample-exact WAV export is also available. |
| Reliability | Analysis runs in a Web Worker. Fingerprints are stored in IndexedDB so an interrupted analysis can resume. Results are cached, and there is a history page. Works offline as a PWA. On low-memory or mobile devices it uses lower resolution and fewer samples. |
| URL import | Direct media URLs are fetched in the browser when the host allows CORS. Platform URLs (YouTube etc.) need the **optional** separately hosted backend in [`server/`](server/) (yt-dlp). Without it, that feature is turned off and the site explains why. |

## Quick start (local)

```powershell
npm install          # also copies the FFmpeg.wasm core into public/ffmpeg
npm run dev          # http://localhost:5173
```

Tests need a native `ffmpeg`/`ffprobe` on PATH (it is used to render the fixtures and to decode them in Node):

```powershell
npm run fixtures     # renders real media with known loops into tests/fixtures
npm test             # unit tests + export tests + detection benchmark
```

## Accuracy

`npm test` runs the same engine code the website uses on 19 real media files rendered with known loops: H.264, VP9, AAC, MP3 and WAV, including two negative controls (no loop). It writes [docs/BENCHMARKS.md](docs/BENCHMARKS.md). Current result: **21 TP / 0 FP / 0 FN**, with a video period/start error of 0 frames and an audio start error ≤ 1.2 ms. These fixtures are synthetic but realistic textures. Real-world footage is harder; see [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## Project layout

```
src/engine/     detection engine (pure TypeScript, runs in a Worker and in Node tests)
src/media/      MP4 parsing, frame extraction, audio decode, FFmpeg.wasm export, URL/backend client
src/worker/     analysis Web Worker
src/storage/    IndexedDB (features, results, history)
src/ui/         React UI (workspace, editor, timeline, loop player, export, history, settings, docs)
server/         OPTIONAL FastAPI + yt-dlp backend (not part of GitHub Pages)
scripts/        fixture/demo generation, FFmpeg core copy, Pages post-build (404 redirect, .nojekyll)
tests/          unit, export, resume and benchmark tests
```

## Documentation

- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): GitHub Pages and optional backend deployment
- [docs/API.md](docs/API.md): optional backend API
- [docs/LIMITATIONS.md](docs/LIMITATIONS.md): browser processing limits and known deviations
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md): measured detection accuracy

## Legal

Only analyse or download content you have the right to use. The optional backend downloads only what yt-dlp can reach without credentials. It refuses DRM-protected formats, never bypasses access controls, and requires the user to confirm they have the right to download.

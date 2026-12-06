# Browser processing limitations and known deviations

This page describes what the website can and cannot do, without overstating it.

## Platform limits

- **Static hosting.** GitHub Pages runs no server code. Everything runs in your browser. Platform URL downloads (yt-dlp) are available only through the optional backend you deploy yourself. Without it, that feature is turned off and the site explains why.
- **Codecs.** Frames are decoded by the browser's own `<video>` element. Whether a file can be analysed depends on which codecs the browser supports: H.264, VP8/VP9 and AV1 are widely supported, while HEVC, ProRes and some MKV/AVI files may not play. If the browser cannot decode a file's audio, FFmpeg.wasm extracts it instead.
- **Frame extraction by seeking.** Frames are read by seeking a hidden `<video>` to `(k + 0.5) / fps`. The frame rate and frame count come from the MP4 `stts` table, or otherwise from measured playback with `requestVideoFrameCallback`. This is exact for constant-frame-rate files. For variable-frame-rate files the frame indices are approximate.
- **Speed.** Long or high-resolution videos are analysed from up to 1500 sampled frames (800 on low-power devices) at 128 px (96 px on low-power devices), then refined at the full frame rate around each candidate. A 12 s clip took about 5.6 s on a desktop in testing; phones are slower.
- **FFmpeg.wasm export** uses the single-threaded core, because GitHub Pages cannot send the COOP/COEP headers needed for `SharedArrayBuffer`. It is several times slower than native ffmpeg: about 4–5 s for a 4 s 640×360 loop on a desktop. Very large files can hit the WebAssembly memory limit (about 2 GB). Use **original quality / stream copy** or a lower export height in that case.
- **Memory.** The worker keeps only compact per-frame fingerprints, not decoded frames. Audio is held as decoded PCM: about 10 MB per minute in mono at 44.1 kHz.
- **MP3 export** adds encoder padding of about 25–50 ms, so an MP3 cannot loop perfectly on its own. For gapless loops use WAV (sample-exact) or the MP4/WebM output.
- **Storage.** Fingerprints, results and history are stored in IndexedDB. A browser can clear this storage when space runs low. You can clear it yourself in Settings.
- **Android Chrome.** Supported, with the low-power settings chosen automatically. iOS Safari works, but it limits background tabs and memory more strictly.

## Algorithm deviations from the original specification

- **OpenCV.js is not bundled.** Optical flow is a pyramidal Lucas–Kanade implementation written from scratch (`src/engine/image/flow.ts`), unit-tested to 0.05 px on known shifts. Farneback dense flow is not implemented. The motion signature uses an 8×8 grid of points instead of dense per-pixel flow.
- **No WebCodecs frame decoding.** Seeking is slower, but it works with every browser-supported container without a separate demuxer.
- Detection works best on loops at least about 1 s long that repeat at least twice. A segment that occurs only once cannot be detected. Heavy re-encoding, cropping or speed changes between repetitions lower the similarity scores, and such repeats may be rejected rather than reported.
- The benchmark uses synthetic but realistic fixtures with exact ground truth (see [BENCHMARKS.md](BENCHMARKS.md)). Accuracy on real-world footage has not been measured against a labelled dataset.

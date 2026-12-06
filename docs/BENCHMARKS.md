# R1 Loop Detector — Detection Benchmark

Generated automatically by `npm test` (tests/benchmark.test.ts) at 2026-12-06T15:47:50.358Z.
Fixtures are real H.264/VP9/AAC/MP3/WAV files rendered by `scripts/make-fixtures.mjs` with known repetitions,
decoded with native FFmpeg and analysed by the same engine code the website runs in a Web Worker.

## Totals

| TP | FP | FN | Precision | Recall | F1 |
|---:|---:|---:|---:|---:|---:|
| 21 | 0 | 0 | 1.000 | 1.000 | 1.000 |

## Timestamp accuracy (matched loops)

| Stream | Matched | Mean period err (ms) | Max period err (ms) | Mean start err (ms) | Max start err (ms) | Mean end err (ms) |
|---|---:|---:|---:|---:|---:|---:|
| video | 10 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |
| audio | 10 | 0.00 | 0.00 | 0.20 | 1.18 | 0.20 |
| combined | 1 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 |

Video fixtures are 15 fps (one frame = 66.7 ms). Audio errors are measured against sample-exact ground truth.

## Per fixture

| Fixture | Category | TP | FP | FN | Time (ms) | Notes |
|---|---|---:|---:|---:|---:|---|
| flame_loop.mp4 | fire / flame motion | 1 | 0 | 0 | 1723 | video 4s: period err 0.0 ms, start err 0.0 ms, reps 3.00 |
| rain_loop.mp4 | rain / water motion | 1 | 0 | 0 | 1923 | video 3.2s: period err 0.0 ms, start err 0.0 ms, reps 4.00 |
| waves_offset_loop.mp4 | ocean waves | 1 | 0 | 0 | 1498 | video 5s: period err 0.0 ms, start err 0.0 ms, reps 2.00 |
| multi_loops.mp4 | multiple loops, different durations | 2 | 0 | 0 | 1959 | video 2.4s: period err 0.0 ms, start err 0.0 ms, reps 3.00<br>video 3.6s: period err 0.0 ms, start err 0.0 ms, reps 2.00 |
| repeated_segment.mp4 | repeated sequence (non-contiguous) | 1 | 0 | 0 | 1611 | video 6.6s: period err 0.0 ms, start err 0.0 ms, reps 2.00 |
| near_identical_loop.mp4 | near-identical repetitions | 1 | 0 | 0 | 972 | video 3s: period err 0.0 ms, start err 0.0 ms, reps 3.00 |
| no_loop_flame.mp4 | negative: continuous flame-like motion | 0 | 0 | 0 | 1187 | no loops expected, none reported |
| static_scene.mp4 | negative: static scene with sensor noise | 0 | 0 | 0 | 522 | no loops expected, none reported |
| rain_loop.webm | WebM/VP9 container | 1 | 0 | 0 | 1119 | video 2.8s: period err 0.0 ms, start err 0.0 ms, reps 3.00 |
| audio_rain_loop.m4a | rain ambience (pink noise) | 1 | 0 | 0 | 316 | audio 3.3s: period err 0.0 ms, start err 0.0 ms, reps 4.00 |
| audio_fire_crackle_loop.mp3 | fire crackling | 1 | 0 | 0 | 253 | audio 2s: period err 0.0 ms, start err 0.0 ms, reps 5.00 |
| audio_ocean_loop.m4a | ocean waves | 1 | 0 | 0 | 399 | audio 6.5s: period err 0.0 ms, start err 0.8 ms, reps 3.00 |
| audio_wind_loop.wav | wind | 1 | 0 | 0 | 381 | audio 4.4s: period err 0.0 ms, start err 0.0 ms, reps 3.00 |
| audio_volume_variation.m4a | repeated audio with volume differences | 1 | 0 | 0 | 309 | audio 3s: period err 0.0 ms, start err 0.0 ms, reps 3.00 |
| audio_multi_loops.m4a | multiple audio loops | 2 | 0 | 0 | 466 | audio 2s: period err 0.0 ms, start err 0.0 ms, reps 3.00<br>audio 3.1s: period err 0.0 ms, start err 1.2 ms, reps 3.00 |
| audio_no_loop.m4a | negative: continuous rain-like noise | 0 | 0 | 0 | 192 | no loops expected, none reported |
| av_synced_loop.mp4 | audio/video synchronization | 3 | 0 | 0 | 1591 | video 4s: period err 0.0 ms, start err 0.0 ms, reps 3.00<br>audio 4s: period err 0.0 ms, start err 0.0 ms, reps 3.00<br>combined 4s: period err 0.0 ms, start err 0.0 ms, reps 3.00 |
| av_audio_only_loop.mp4 | audio loop without visual repetition | 1 | 0 | 0 | 1350 | audio 2.7s: period err 0.0 ms, start err 0.0 ms, reps 4.00 |
| long_30fps_av.mp4 | long file (30 fps, coarse sampling), independent A/V loops | 2 | 0 | 0 | 14634 | video 7.4s: period err 0.0 ms, start err 0.0 ms, reps 15.00<br>audio 5.1s: period err 0.0 ms, start err 0.0 ms, reps 22.41 |

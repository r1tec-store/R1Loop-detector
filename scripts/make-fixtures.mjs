#!/usr/bin/env node
/**
 * Generates real encoded media fixtures (H.264/AAC MP4, WebM, M4A) with KNOWN repeating
 * sequences using native FFmpeg, plus a ground-truth manifest (tests/fixtures/manifest.json).
 *
 * Content is synthetic but motion-rich and non-periodic within each base clip:
 *  - "flame-like": static noise field scrolled upward + per-frame (temporal) noise flicker, warm tint
 *  - "rain-like": sparse bright specks stretched vertically, scrolled downward fast, flicker
 *  - "wave-like": quasi-periodic sinusoidal surface (incommensurate frequencies) + noise
 *  - audio: pink/brown/white noise ambiences, random crackle impulses, tones, AM "surf"
 * A base clip is rendered once (near-lossless), then repeated by concatenation and
 * re-encoded lossy — so repetitions are pixel-identical before compression and only
 * codec noise differs, exactly like real looped ambient videos.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'tests', 'fixtures');
const tmp = join(out, '_tmp');
mkdirSync(tmp, { recursive: true });

const W = 320;
const H = 180;
const FPS = 15;

function ff(args) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
}

// ---------------- video base generators (near-lossless intermediates) ----------------
function flame(file, d, seed, speed = 45) {
  const canvasH = 3600;
  ff([
    '-f', 'lavfi', '-i', `color=c=0x808080:s=${W}x${canvasH}:r=${FPS}:d=${d}`,
    '-vf',
    [
      `noise=alls=100:allf=u:all_seed=${seed}`,
      'gblur=sigma=7',
      "lutyuv=y='clip((val-128)*9+110,0,255)':u=128:v=128",
      `crop=${W}:${H}:'8*sin(t*1.3)+8':'${canvasH - H - 20}-t*${speed}'`,
      `noise=alls=30:allf=t+u:all_seed=${seed + 1000}`,
      'gblur=sigma=1.2',
      'format=rgb24',
      "lutrgb=r='clip(val*1.25,0,255)':g='val*0.62':b='val*0.18'",
      'format=yuv420p',
    ].join(','),
    '-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast', file,
  ]);
}

function rain(file, d, seed, speed = 260) {
  const canvasH = 3600;
  ff([
    '-f', 'lavfi', '-i', `color=c=0x808080:s=${W}x${canvasH}:r=${FPS}:d=${d}`,
    '-vf',
    [
      `noise=alls=100:allf=u:all_seed=${seed}`,
      "lutyuv=y='if(gt(val,170),235,46)':u=132:v=122",
      'avgblur=sizeX=1:sizeY=9',
      `crop=${W}:${H}:0:'t*${speed}'`,
      `noise=alls=14:allf=t+u:all_seed=${seed + 1000}`,
      'format=yuv420p',
    ].join(','),
    '-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast', file,
  ]);
}

function waves(file, d, phase = 0) {
  ff([
    '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${FPS}:d=${d}`,
    '-vf',
    [
      `geq=lum='110+55*sin(X/23+(T+${phase})*1.7+3*sin(Y/40+(T+${phase})*0.37))+25*sin(Y/11-(T+${phase})*2.3+X/90)':cb='150+10*sin(Y/30+(T+${phase})*0.5)':cr='100'`,
      'noise=alls=8:allf=t+u:all_seed=3',
      'format=yuv420p',
    ].join(','),
    '-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast', file,
  ]);
}

function stillScene(file, d) {
  ff([
    '-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=${FPS}:d=${d}`,
    '-vf', "select='eq(n,0)',loop=loop=-1:size=1:start=0,setpts=N/FRAME_RATE/TB,noise=alls=6:allf=t+u:all_seed=9,format=yuv420p",
    '-t', String(d), '-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast', file,
  ]);
}

/** Concatenate intermediates (list of files) and encode lossy. Optional audio file to mux. */
function concatEncode(files, outFile, { audio = null, codec = 'h264', vfilter = null } = {}) {
  const list = join(tmp, `list_${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(list, files.map((f) => `file '${f.replace(/\\/g, '/')}'`).join('\n'));
  const args = ['-f', 'concat', '-safe', '0', '-i', list];
  if (audio) args.push('-i', audio);
  if (vfilter) args.push('-vf', vfilter);
  if (codec === 'h264') args.push('-c:v', 'libx264', '-crf', '21', '-preset', 'veryfast', '-g', '30', '-pix_fmt', 'yuv420p');
  else args.push('-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '34', '-deadline', 'realtime', '-cpu-used', '8', '-g', '30');
  if (audio) args.push('-c:a', codec === 'h264' ? 'aac' : 'libopus', '-b:a', '128k', '-shortest');
  args.push('-map', '0:v:0');
  if (audio) args.push('-map', '1:a:0');
  args.push(outFile);
  ff(args);
  rmSync(list);
}

/** Apply a filter to an intermediate (for near-identical variations). */
function variant(src, dst, vf) {
  ff(['-i', src, '-vf', vf + ',format=yuv420p', '-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast', dst]);
}

// ---------------- audio generators (WAV intermediates, 44.1 kHz) ----------------
const SR = 44100;
function anoise(file, d, color, seed, amp = 0.3, filter = null) {
  const args = ['-f', 'lavfi', '-i', `anoisesrc=d=${d}:c=${color}:r=${SR}:a=${amp}:s=${seed}`];
  if (filter) args.push('-af', filter);
  args.push('-c:a', 'pcm_s16le', file);
  ff(args);
}
function aeval(file, d, expr, filter = null) {
  const args = ['-f', 'lavfi', '-i', `aevalsrc='${expr}':s=${SR}:d=${d}`];
  if (filter) args.push('-af', filter);
  args.push('-c:a', 'pcm_s16le', file);
  ff(args);
}
function crackle(file, d, seed) {
  // brown-noise bed + random crackle impulses with short decays
  const bed = join(tmp, `bed_${seed}.wav`);
  anoise(bed, d, 'brown', seed, 0.25);
  const imp = join(tmp, `imp_${seed}.wav`);
  aeval(imp, d, `0.9*gt(random(${seed % 10}),0.9992)*(random(${(seed + 1) % 10})-0.5)*2`, 'lowpass=f=6000,aecho=0.6:0.3:6:0.5');
  const N = Math.round(d * SR);
  ff(['-i', bed, '-i', imp, '-filter_complex', `amix=inputs=2:normalize=0,apad=whole_len=${N},atrim=end_sample=${N}`, '-c:a', 'pcm_s16le', file]);
}
function aconcat(files, outFile, codec = 'aac') {
  const list = join(tmp, `alist_${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(list, files.map((f) => `file '${f.replace(/\\/g, '/')}'`).join('\n'));
  const args = ['-f', 'concat', '-safe', '0', '-i', list];
  if (codec === 'aac') args.push('-c:a', 'aac', '-b:a', '160k');
  else if (codec === 'wav') args.push('-c:a', 'pcm_s16le');
  else if (codec === 'mp3') args.push('-c:a', 'libmp3lame', '-b:a', '192k');
  args.push(outFile);
  ff(args);
  rmSync(list);
}
function avol(src, dst, gain) {
  ff(['-i', src, '-af', `volume=${gain}`, '-c:a', 'pcm_s16le', dst]);
}

const T = (n) => join(tmp, n);
const O = (n) => join(out, n);
const manifest = [];
const fixture = (name, truth, meta = {}) => manifest.push({ file: name, ...meta, truth });

console.log('Generating video fixtures...');
// 1. flame loop 4.0 s x3
flame(T('flame_a.mp4'), 4.0, 11);
concatEncode([T('flame_a.mp4'), T('flame_a.mp4'), T('flame_a.mp4')], O('flame_loop.mp4'));
fixture('flame_loop.mp4', [{ stream: 'video', kind: 'periodic', period: 4.0, start: 0, repetitions: 3 }], { category: 'fire / flame motion' });

// 2. rain loop 3.2 s x4
rain(T('rain_a.mp4'), 3.2, 21);
concatEncode([T('rain_a.mp4'), T('rain_a.mp4'), T('rain_a.mp4'), T('rain_a.mp4')], O('rain_loop.mp4'));
fixture('rain_loop.mp4', [{ stream: 'video', kind: 'periodic', period: 3.2, start: 0, repetitions: 4 }], { category: 'rain / water motion' });

// 3. ocean-like waves: 2.0 s unique intro, then 5.0 s loop x2 (tests start detection)
waves(T('waves_intro.mp4'), 2.0, 100);
waves(T('waves_a.mp4'), 5.0, 0);
concatEncode([T('waves_intro.mp4'), T('waves_a.mp4'), T('waves_a.mp4')], O('waves_offset_loop.mp4'));
fixture('waves_offset_loop.mp4', [{ stream: 'video', kind: 'periodic', period: 5.0, start: 2.0, repetitions: 2 }], { category: 'ocean waves' });

// 4. multiple loops: flame 2.4 s x3 then rain 3.6 s x2
flame(T('flame_b.mp4'), 2.4, 31);
rain(T('rain_b.mp4'), 3.6, 41);
concatEncode([T('flame_b.mp4'), T('flame_b.mp4'), T('flame_b.mp4'), T('rain_b.mp4'), T('rain_b.mp4')], O('multi_loops.mp4'));
fixture(
  'multi_loops.mp4',
  [
    { stream: 'video', kind: 'periodic', period: 2.4, start: 0, repetitions: 3 },
    { stream: 'video', kind: 'periodic', period: 3.6, start: 7.2, repetitions: 2 },
  ],
  { category: 'multiple loops, different durations' },
);

// 5. repeated (non-contiguous) segment: X(3) A(2.6) Y(4) A(2.6) Z(2)
flame(T('seg_x.mp4'), 3.0, 51);
rain(T('seg_a.mp4'), 2.6, 52);
flame(T('seg_y.mp4'), 4.0, 53);
waves(T('seg_z.mp4'), 2.0, 40);
concatEncode([T('seg_x.mp4'), T('seg_a.mp4'), T('seg_y.mp4'), T('seg_a.mp4'), T('seg_z.mp4')], O('repeated_segment.mp4'));
fixture('repeated_segment.mp4', [{ stream: 'video', kind: 'repeated-segment', period: 6.6, start: 3.0, duration: 2.6, repetitions: 2 }], {
  category: 'repeated sequence (non-contiguous)',
});

// 6. near-identical repetitions: brightness shift + extra noise on the 2nd instance
flame(T('near_a.mp4'), 3.0, 61);
variant(T('near_a.mp4'), T('near_b.mp4'), 'eq=brightness=0.04,noise=alls=10:allf=t+u:all_seed=77');
concatEncode([T('near_a.mp4'), T('near_b.mp4'), T('near_a.mp4')], O('near_identical_loop.mp4'));
fixture('near_identical_loop.mp4', [{ stream: 'video', kind: 'periodic', period: 3.0, start: 0, repetitions: 3 }], {
  category: 'near-identical repetitions',
});

// 7. negative controls
flame(T('noloop.mp4'), 12.0, 71, 30);
concatEncode([T('noloop.mp4')], O('no_loop_flame.mp4'));
fixture('no_loop_flame.mp4', [], { category: 'negative: continuous flame-like motion' });
stillScene(T('still.mp4'), 8.0);
concatEncode([T('still.mp4')], O('static_scene.mp4'));
fixture('static_scene.mp4', [], { category: 'negative: static scene with sensor noise' });

// 8. WebM container: rain 2.8 s x3 (VP9)
rain(T('rain_c.mp4'), 2.8, 81);
concatEncode([T('rain_c.mp4'), T('rain_c.mp4'), T('rain_c.mp4')], O('rain_loop.webm'), { codec: 'vp9' });
fixture('rain_loop.webm', [{ stream: 'video', kind: 'periodic', period: 2.8, start: 0, repetitions: 3 }], { category: 'WebM/VP9 container' });

console.log('Generating audio fixtures...');
// A1. rain-like pink noise loop 3.3 s x4
anoise(T('rain_a.wav'), 3.3, 'pink', 5, 0.35);
aconcat([T('rain_a.wav'), T('rain_a.wav'), T('rain_a.wav'), T('rain_a.wav')], O('audio_rain_loop.m4a'));
fixture('audio_rain_loop.m4a', [{ stream: 'audio', kind: 'periodic', period: 3.3, start: 0, repetitions: 4 }], { category: 'rain ambience (pink noise)' });

// A2. fire crackle 2.0 s x5
crackle(T('crackle_a.wav'), 2.0, 13);
aconcat([T('crackle_a.wav'), T('crackle_a.wav'), T('crackle_a.wav'), T('crackle_a.wav'), T('crackle_a.wav')], O('audio_fire_crackle_loop.mp3'), 'mp3');
fixture('audio_fire_crackle_loop.mp3', [{ stream: 'audio', kind: 'periodic', period: 2.0, start: 0, repetitions: 5 }], { category: 'fire crackling' });

// A3. ocean surf: brown noise with slow amplitude modulation, 6.5 s x3, 1.5 s unique intro
anoise(T('surf_intro.wav'), 1.5, 'brown', 91, 0.4);
anoise(T('surf_a.wav'), 6.5, 'brown', 17, 0.4, "volume='0.35+0.65*pow(sin(PI*t/3.1),2)':eval=frame");
aconcat([T('surf_intro.wav'), T('surf_a.wav'), T('surf_a.wav'), T('surf_a.wav')], O('audio_ocean_loop.m4a'));
fixture('audio_ocean_loop.m4a', [{ stream: 'audio', kind: 'periodic', period: 6.5, start: 1.5, repetitions: 3 }], { category: 'ocean waves' });

// A4. wind: band-passed white noise, 4.4 s x3
anoise(T('wind_a.wav'), 4.4, 'white', 23, 0.5, 'bandpass=f=500:width_type=o:w=1.5,lowpass=f=2000');
aconcat([T('wind_a.wav'), T('wind_a.wav'), T('wind_a.wav')], O('audio_wind_loop.wav'), 'wav');
fixture('audio_wind_loop.wav', [{ stream: 'audio', kind: 'periodic', period: 4.4, start: 0, repetitions: 3 }], { category: 'wind' });

// A5. volume differences between repetitions (1.0, 0.6, 0.85)
aeval(T('tone_a.wav'), 3.0, '0.25*sin(2*PI*(220+110*floor(t*2))*t)+0.08*(random(0)-0.5)');
avol(T('tone_a.wav'), T('tone_b.wav'), 0.6);
avol(T('tone_a.wav'), T('tone_c.wav'), 0.85);
aconcat([T('tone_a.wav'), T('tone_b.wav'), T('tone_c.wav')], O('audio_volume_variation.m4a'));
fixture('audio_volume_variation.m4a', [{ stream: 'audio', kind: 'periodic', period: 3.0, start: 0, repetitions: 3 }], {
  category: 'repeated audio with volume differences',
});

// A6. multiple audio loops: pink 2.0 s x3 then crackle 3.1 s x3
anoise(T('mA.wav'), 2.0, 'pink', 33, 0.3);
crackle(T('mB.wav'), 3.1, 34);
aconcat([T('mA.wav'), T('mA.wav'), T('mA.wav'), T('mB.wav'), T('mB.wav'), T('mB.wav')], O('audio_multi_loops.m4a'));
fixture(
  'audio_multi_loops.m4a',
  [
    { stream: 'audio', kind: 'periodic', period: 2.0, start: 0, repetitions: 3 },
    { stream: 'audio', kind: 'periodic', period: 3.1, start: 6.0, repetitions: 3 },
  ],
  { category: 'multiple audio loops' },
);

// A7. negative: 15 s continuous pink noise
anoise(T('neg.wav'), 15, 'pink', 99, 0.35);
aconcat([T('neg.wav')], O('audio_no_loop.m4a'));
fixture('audio_no_loop.m4a', [], { category: 'negative: continuous rain-like noise' });

console.log('Generating audio+video fixtures...');
// AV1. synchronized: flame 4.0 s x3 with pink-noise audio 4.0 s x3 (same boundaries)
anoise(T('av_a.wav'), 4.0, 'pink', 44, 0.3);
aconcat([T('av_a.wav'), T('av_a.wav'), T('av_a.wav')], T('av_audio.wav'), 'wav');
concatEncode([T('flame_a.mp4'), T('flame_a.mp4'), T('flame_a.mp4')], O('av_synced_loop.mp4'), { audio: T('av_audio.wav') });
fixture(
  'av_synced_loop.mp4',
  [
    { stream: 'video', kind: 'periodic', period: 4.0, start: 0, repetitions: 3 },
    { stream: 'audio', kind: 'periodic', period: 4.0, start: 0, repetitions: 3 },
    { stream: 'combined', kind: 'periodic', period: 4.0, start: 0, repetitions: 3 },
  ],
  { category: 'audio/video synchronization' },
);

// AV2. independent: continuous (non-looping) video with a looping audio track (2.7 s)
anoise(T('ind_a.wav'), 2.7, 'brown', 55, 0.4, 'highpass=f=80');
aconcat([T('ind_a.wav'), T('ind_a.wav'), T('ind_a.wav'), T('ind_a.wav')], T('ind_audio.wav'), 'wav');
flame(T('ind_v.mp4'), 10.8, 56, 30);
concatEncode([T('ind_v.mp4')], O('av_audio_only_loop.mp4'), { audio: T('ind_audio.wav') });
fixture('av_audio_only_loop.mp4', [{ stream: 'audio', kind: 'periodic', period: 2.7, start: 0, repetitions: 4 }], {
  category: 'audio loop without visual repetition',
});

// LONG: 120 s @ 30 fps (forces coarse sampling + full-rate refinement), 3.3 s unique intro then a
// 7.4 s visual loop; independent audio loop of 5.1 s starting at 0 (different boundaries than video).
if (!process.env.SKIP_LONG) {
  const FPS_SAVE = FPS;
  const flame30 = (file, d, seed) =>
    ff([
      '-f', 'lavfi', '-i', `color=c=0x808080:s=${W}x3600:r=30:d=${d}`,
      '-vf',
      [
        `noise=alls=100:allf=u:all_seed=${seed}`,
        'gblur=sigma=7',
        "lutyuv=y='clip((val-128)*9+110,0,255)':u=128:v=128",
        `crop=${W}:${H}:'8*sin(t*1.3)+8':'3400-t*40'`,
        `noise=alls=30:allf=t+u:all_seed=${seed + 1000}`,
        'gblur=sigma=1.2',
        'format=rgb24',
        "lutrgb=r='clip(val*1.25,0,255)':g='val*0.62':b='val*0.18'",
        'format=yuv420p',
      ].join(','),
      '-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast', file,
    ]);
  flame30(T('long_intro.mp4'), 3.3, 301);
  flame30(T('long_a.mp4'), 7.4, 302);
  const reps = Math.floor((120 - 3.3) / 7.4);
  anoise(T('long_aud.wav'), 5.1, 'pink', 303, 0.3);
  const audReps = Math.ceil((3.3 + reps * 7.4) / 5.1);
  aconcat(Array(audReps).fill(T('long_aud.wav')), T('long_audio.wav'), 'wav');
  concatEncode([T('long_intro.mp4'), ...Array(reps).fill(T('long_a.mp4'))], O('long_30fps_av.mp4'), { audio: T('long_audio.wav') });
  const vidDur = 3.3 + reps * 7.4;
  fixture(
    'long_30fps_av.mp4',
    [
      { stream: 'video', kind: 'periodic', period: 7.4, start: 3.3, repetitions: reps },
      { stream: 'audio', kind: 'periodic', period: 5.1, start: 0, repetitions: vidDur / 5.1 },
    ],
    { category: 'long file (30 fps, coarse sampling), independent A/V loops' },
  );
  void FPS_SAVE;
}

writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
rmSync(tmp, { recursive: true, force: true });
console.log(`Wrote ${manifest.length} fixtures to ${out}`);

#!/usr/bin/env node
// Renders the website's demo clip (public/samples/demo-loop.mp4): a synthetic flame-like scene
// (640x360, 24 fps) whose 4.0 s base clip repeats 3x, with a crackling-fire audio bed that
// repeats with the same 4.0 s period. Ground truth: video & audio period 4.000 s, start 0.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const root = process.cwd();
const tmp = join(root, 'tests', '_demo_tmp');
mkdirSync(tmp, { recursive: true });
mkdirSync(join(root, 'public', 'samples'), { recursive: true });
const ff = (a) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...a], { stdio: 'inherit' });
const W = 640, H = 360, FPS = 24, D = 4.0, SR = 48000;
ff([
  '-f', 'lavfi', '-i', `color=c=0x808080:s=${W}x4000:r=${FPS}:d=${D}`,
  '-vf', [
    'noise=alls=100:allf=u:all_seed=7', 'gblur=sigma=9', "lutyuv=y='clip((val-128)*9+105,0,255)':u=128:v=128",
    `crop=${W}:${H}:'10*sin(t*1.4)+10':'3600-t*70'`, 'noise=alls=26:allf=t+u:all_seed=8', 'gblur=sigma=1.4',
    'format=rgb24', "lutrgb=r='clip(val*1.3,0,255)':g='val*0.6':b='val*0.16'",
    "geq=r='r(X,Y)*(0.55+0.6*Y/H)':g='g(X,Y)*(0.5+0.6*Y/H)':b='b(X,Y)'", 'format=yuv420p',
  ].join(','),
  '-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast', join(tmp, 'v.mp4'),
]);
ff(['-f', 'lavfi', '-i', `anoisesrc=d=${D}:c=brown:r=${SR}:a=0.22:s=5`, '-c:a', 'pcm_s16le', join(tmp, 'bed.wav')]);
ff(['-f', 'lavfi', '-i', `aevalsrc='0.85*gt(random(0),0.99925)*(random(1)-0.5)*2':s=${SR}:d=${D}`, '-af', 'lowpass=f=7000,aecho=0.6:0.3:7:0.45', '-c:a', 'pcm_s16le', join(tmp, 'imp.wav')]);
const N = Math.round(D * SR);
ff(['-i', join(tmp, 'bed.wav'), '-i', join(tmp, 'imp.wav'), '-filter_complex', `amix=inputs=2:normalize=0,apad=whole_len=${N},atrim=end_sample=${N}`, '-c:a', 'pcm_s16le', join(tmp, 'a.wav')]);
const list = (f, n) => { const p = join(tmp, `${f}.txt`); writeFileSync(p, Array(n).fill(`file '${join(tmp, f).split(String.fromCharCode(92)).join('/')}'`).join('\n')); return p; };
ff(['-f', 'concat', '-safe', '0', '-i', list('v.mp4', 3), '-f', 'concat', '-safe', '0', '-i', list('a.wav', 3),
  '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-crf', '23', '-preset', 'medium', '-g', '48', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-shortest', join(root, 'public', 'samples', 'demo-loop.mp4')]);
rmSync(tmp, { recursive: true, force: true });
console.log('wrote public/samples/demo-loop.mp4');

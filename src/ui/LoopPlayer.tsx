/**
 * Seamless loop preview.
 * Video: two <video> elements are double-buffered. The standby element is pre-seeked to the
 * loop's first frame; when the active element presents the loop's last frame (measured with
 * requestVideoFrameCallback media timestamps) the standby starts one frame later and they swap.
 * Audio: Web Audio AudioBufferSourceNode — sample-accurate gapless looping (loopStart/loopEnd).
 * When A/V are locked the audio loop is re-triggered on every video wrap so both stay in sync.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { extractLoop } from '../engine/wav';

export interface LoopPlayerHandle {
  play(opts?: { seamTest?: boolean; normal?: boolean }): void;
  pause(): void;
  seek(t: number): void;
  isPlaying(): boolean;
}

interface Props {
  url: string;
  hasVideo: boolean;
  fps: number;
  duration: number;
  videoRange: [number, number] | null; // frames [start, end)
  audioRange: [number, number] | null; // seconds
  audioBuffer: AudioBuffer | null;
  audioCrossfadeMs: number;
  locked: boolean;
  onTime?: (t: number) => void;
  onPlayingChange?: (p: boolean) => void;
  label?: string;
}

type RVFC = (cb: (now: number, meta: { mediaTime: number }) => void) => number;

const LoopPlayer = forwardRef<LoopPlayerHandle, Props>(function LoopPlayer(p, ref) {
  const vA = useRef<HTMLVideoElement>(null);
  const vB = useRef<HTMLVideoElement>(null);
  const active = useRef(0);
  const playing = useRef(false);
  const normal = useRef(false);
  const wrapTimer = useRef<number | null>(null);
  const raf = useRef<number | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const srcRef = useRef<AudioBufferSourceNode | null>(null);
  const audioT0 = useRef(0);
  const audioOffset0 = useRef(0);
  const [wraps, setWraps] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const props = useRef(p);
  props.current = p;
  const loopBuf = useRef<{ key: string; buf: AudioBuffer } | null>(null);

  const els = () => [vA.current!, vB.current!];
  const fd = () => 1 / props.current.fps;

  const prepare = useCallback((el: HTMLVideoElement, startFrame: number) => {
    el.pause();
    const t = (startFrame + 0.5) / props.current.fps;
    if (Math.abs(el.currentTime - t) > 1e-4) el.currentTime = t;
  }, []);

  const audioLoopBuffer = useCallback((): { buf: AudioBuffer; start: number; end: number } | null => {
    const { audioBuffer, audioRange, audioCrossfadeMs } = props.current;
    if (!audioBuffer || !audioRange) return null;
    if (audioCrossfadeMs <= 0) return { buf: audioBuffer, start: audioRange[0], end: audioRange[1] };
    const key = `${audioRange[0]}|${audioRange[1]}|${audioCrossfadeMs}`;
    if (loopBuf.current?.key !== key) {
      const sr = audioBuffer.sampleRate;
      const chans = Array.from({ length: audioBuffer.numberOfChannels }, (_, c) => audioBuffer.getChannelData(c));
      const s = Math.round(audioRange[0] * sr);
      const e = Math.round(audioRange[1] * sr);
      const out = extractLoop(chans, s, e, Math.round((audioCrossfadeMs / 1000) * sr));
      const ctx = ctxRef.current!;
      const b = ctx.createBuffer(out.length, out[0].length, sr);
      out.forEach((ch, i) => b.copyToChannel(ch as Float32Array<ArrayBuffer>, i));
      loopBuf.current = { key, buf: b };
    }
    return { buf: loopBuf.current.buf, start: 0, end: loopBuf.current.buf.duration };
  }, []);

  const stopAudio = useCallback((when?: number) => {
    try {
      srcRef.current?.stop(when);
    } catch {
      /* already stopped */
    }
    srcRef.current = null;
  }, []);

  const startAudio = useCallback(
    (offsetInLoop = 0, loopForever = true) => {
      const ctx = ctxRef.current;
      if (!ctx) return;
      const l = audioLoopBuffer();
      if (!l) return;
      const old = srcRef.current;
      const src = ctx.createBufferSource();
      src.buffer = l.buf;
      src.connect(ctx.destination);
      const when = ctx.currentTime + 0.005;
      if (normal.current) {
        src.start(when, Math.max(0, l.start + offsetInLoop));
      } else if (loopForever) {
        src.loop = true;
        src.loopStart = l.start;
        src.loopEnd = l.end;
        src.start(when, l.start + offsetInLoop);
      } else {
        src.start(when, l.start + offsetInLoop, l.end - l.start - offsetInLoop);
      }
      if (old) {
        try {
          old.stop(when);
        } catch {
          /* ignore */
        }
      }
      srcRef.current = src;
      audioT0.current = when;
      audioOffset0.current = offsetInLoop;
    },
    [audioLoopBuffer],
  );

  const wrap = useCallback(() => {
    wrapTimer.current = null;
    if (!playing.current) return;
    const { videoRange, locked } = props.current;
    if (!videoRange) return;
    const [a, b] = els();
    const cur = active.current === 0 ? a : b;
    const next = active.current === 0 ? b : a;
    void next.play().catch(() => undefined);
    next.style.opacity = '1';
    cur.style.opacity = '0';
    active.current ^= 1;
    if (locked && props.current.audioBuffer && props.current.audioRange) startAudio(0, false);
    setWraps((w) => w + 1);
    window.setTimeout(() => prepare(cur, videoRange[0]), 30);
    watch();
  }, [prepare, startAudio]);

  const watch = useCallback(() => {
    const { videoRange, hasVideo } = props.current;
    if (!hasVideo || !videoRange) return;
    const el = els()[active.current];
    const lastPts = (videoRange[1] - 1) / props.current.fps;
    const anyEl = el as HTMLVideoElement & { requestVideoFrameCallback?: RVFC };
    if (anyEl.requestVideoFrameCallback) {
      const cb = (_now: number, meta: { mediaTime: number }) => {
        if (!playing.current || els()[active.current] !== el) return;
        if (!normal.current && meta.mediaTime >= lastPts - 1e-3) {
          if (wrapTimer.current === null) wrapTimer.current = window.setTimeout(wrap, Math.max(0, fd() * 1000 - 6));
          return;
        }
        anyEl.requestVideoFrameCallback!(cb);
      };
      anyEl.requestVideoFrameCallback(cb);
    } else {
      const poll = () => {
        if (!playing.current || els()[active.current] !== el) return;
        if (!normal.current && el.currentTime >= videoRange[1] / props.current.fps - fd() * 0.5) {
          wrap();
          return;
        }
        requestAnimationFrame(poll);
      };
      requestAnimationFrame(poll);
    }
  }, [wrap]);

  const tick = useCallback(() => {
    const { hasVideo, onTime, audioRange } = props.current;
    if (hasVideo) onTime?.(els()[active.current].currentTime);
    else if (ctxRef.current && audioRange) {
      const len = audioRange[1] - audioRange[0];
      const el = ctxRef.current.currentTime - audioT0.current + audioOffset0.current;
      onTime?.(audioRange[0] + (len > 0 ? ((el % len) + len) % len : 0));
    }
    if (playing.current) raf.current = requestAnimationFrame(tick);
  }, []);

  const pause = useCallback(() => {
    playing.current = false;
    setIsPlaying(false);
    props.current.onPlayingChange?.(false);
    if (wrapTimer.current) window.clearTimeout(wrapTimer.current);
    wrapTimer.current = null;
    [vA.current, vB.current].forEach((e) => e?.pause());
    stopAudio();
    if (raf.current) cancelAnimationFrame(raf.current);
  }, [stopAudio]);

  const play = useCallback(
    (opts: { seamTest?: boolean; normal?: boolean } = {}) => {
      pause();
      normal.current = !!opts.normal;
      const { videoRange, audioRange, audioBuffer, hasVideo, fps } = props.current;
      if (audioBuffer && !ctxRef.current) ctxRef.current = new AudioContext();
      void ctxRef.current?.resume();
      playing.current = true;
      setIsPlaying(true);
      props.current.onPlayingChange?.(true);
      setWraps(0);
      let audioOffset = 0;
      if (hasVideo && videoRange) {
        const [a, b] = els();
        active.current = 0;
        a.style.opacity = '1';
        b.style.opacity = '0';
        let startFrame = videoRange[0];
        if (opts.seamTest) startFrame = Math.max(videoRange[0], videoRange[1] - Math.round(1.5 * fps));
        prepare(b, videoRange[0]);
        const t = (startFrame + 0.5) / fps;
        a.currentTime = t;
        const useOwnAudio = !audioBuffer;
        a.muted = !useOwnAudio;
        b.muted = !useOwnAudio;
        audioOffset = (startFrame - videoRange[0]) / fps;
        const go = () => {
          void a.play().catch(() => undefined);
          watch();
        };
        if (a.seeking) a.addEventListener('seeked', go, { once: true });
        else go();
      }
      if (audioBuffer && audioRange) {
        const len = audioRange[1] - audioRange[0];
        if (!hasVideo && opts.seamTest) audioOffset = Math.max(0, len - 1.5);
        const locked = props.current.locked && hasVideo;
        startAudio(Math.min(Math.max(0, audioOffset), Math.max(0, len - 0.01)), !locked);
      }
      raf.current = requestAnimationFrame(tick);
    },
    [pause, prepare, startAudio, tick, watch],
  );

  useImperativeHandle(ref, () => ({
    play,
    pause,
    seek: (t: number) => {
      if (!props.current.hasVideo) return;
      pause();
      const el = els()[active.current];
      el.currentTime = t;
      props.current.onTime?.(t);
    },
    isPlaying: () => playing.current,
  }));

  // restart cleanly when the boundaries change during playback
  const rangeKey = `${p.videoRange?.join(',')}|${p.audioRange?.join(',')}|${p.audioCrossfadeMs}|${p.locked}`;
  useEffect(() => {
    if (playing.current) play({ normal: normal.current });
    else if (p.hasVideo && p.videoRange) {
      const [a, b] = els();
      prepare(b, p.videoRange[0]);
      if (active.current === 1) {
        active.current = 0;
        a.style.opacity = '1';
        b.style.opacity = '0';
      }
      prepare(a, p.videoRange[0]);
      p.onTime?.(p.videoRange[0] / p.fps);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rangeKey]);

  useEffect(
    () => () => {
      pause();
      void ctxRef.current?.close();
    },
    [pause],
  );

  return (
    <div className={`player ${p.hasVideo ? '' : 'audio-only'}`}>
      {p.hasVideo ? (
        <>
          <video ref={vA} src={p.url} playsInline muted preload="auto" style={{ opacity: 1 }} />
          <video ref={vB} src={p.url} playsInline muted preload="auto" style={{ opacity: 0 }} />
        </>
      ) : (
        <div className="col" style={{ alignItems: 'center', gap: 6 }}>
          <div style={{ fontSize: 28 }}>🎧</div>
          <div className="small">Audio loop preview (Web Audio, sample-accurate)</div>
        </div>
      )}
      <div className="hud">
        {p.label && <span className="badge combined">{p.label}</span>}
        {isPlaying && <span className="badge">{normal.current ? 'normal playback' : `loop · wraps ${wraps}`}</span>}
      </div>
    </div>
  );
});

export default LoopPlayer;

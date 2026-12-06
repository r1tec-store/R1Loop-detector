/**
 * PCM utilities: loop extraction with optional seamless crossfade, and 16-bit WAV encoding.
 */

/**
 * Extracts [start, end) samples. With crossfade > 0, the first `xf` samples are blended with the
 * natural continuation after `end` (equal-power), so the wrap end -> start continues exactly
 * like the source did:  out[t] = cont[t]*cos + seg[t]*sin  for t < xf, where cont[t] = x[end + t].
 * The loop length stays exactly end - start samples.
 */
export function extractLoop(channels: Float32Array[], start: number, end: number, crossfadeSamples = 0): Float32Array[] {
  const len = Math.max(0, end - start);
  return channels.map((x) => {
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) out[i] = x[start + i] ?? 0;
    const xf = Math.min(crossfadeSamples, len >> 1, Math.max(0, x.length - end));
    for (let t = 0; t < xf; t++) {
      const a = ((t + 0.5) / xf) * (Math.PI / 2);
      const cont = x[end + t] ?? 0;
      out[t] = cont * Math.cos(a) + out[t] * Math.sin(a);
    }
    return out;
  });
}

/** Repeats a loop n times (seamless concatenation). */
export function repeatLoop(channels: Float32Array[], n: number): Float32Array[] {
  return channels.map((c) => {
    const out = new Float32Array(c.length * n);
    for (let k = 0; k < n; k++) out.set(c, k * c.length);
    return out;
  });
}

export function encodeWav(channels: Float32Array[], sampleRate: number): ArrayBuffer {
  const nCh = channels.length;
  const len = channels[0]?.length ?? 0;
  const bytes = 44 + len * nCh * 2;
  const buf = new ArrayBuffer(bytes);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, bytes - 8, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, nCh, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * nCh * 2, true);
  v.setUint16(32, nCh * 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, len * nCh * 2, true);
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < nCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(o, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
      o += 2;
    }
  }
  return buf;
}

/** Parses a 16-bit PCM WAV (used by tests to validate exports). */
export function decodeWav16(buf: ArrayBuffer): { sampleRate: number; channels: Float32Array[] } {
  const v = new DataView(buf);
  const nCh = v.getUint16(22, true);
  const sr = v.getUint32(24, true);
  let o = 12;
  while (o + 8 < buf.byteLength) {
    const id = String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
    const size = v.getUint32(o + 4, true);
    if (id === 'data') {
      const n = size / 2 / nCh;
      const ch = Array.from({ length: nCh }, () => new Float32Array(n));
      for (let i = 0; i < n; i++) for (let c = 0; c < nCh; c++) ch[c][i] = v.getInt16(o + 8 + (i * nCh + c) * 2, true) / 0x8000;
      return { sampleRate: sr, channels: ch };
    }
    o += 8 + size;
  }
  throw new Error('No data chunk');
}

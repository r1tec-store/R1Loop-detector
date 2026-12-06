/**
 * Minimal ISO-BMFF (MP4/MOV) parser: reads only box headers and the video track's
 * mdhd/stts/elst/tkhd boxes via File.slice, so even multi-GB files are not loaded into RAM.
 * Gives exact frame count, timescale-based frame durations and the edit-list start offset.
 */
export interface Mp4VideoInfo {
  timescale: number;
  durationSec: number;
  frameCount: number;
  fps: number;
  /** True if all frame durations are equal (constant frame rate). */
  cfr: boolean;
  /** Media time of first presented sample (edit list), seconds. */
  startOffsetSec: number;
  width: number;
  height: number;
  codec: string;
  hasAudio: boolean;
  audioSampleRate?: number;
}

async function readBytes(file: Blob, pos: number, len: number): Promise<DataView> {
  const buf = await file.slice(pos, pos + len).arrayBuffer();
  return new DataView(buf);
}

function fourcc(v: DataView, o: number): string {
  return String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
}

interface Box {
  type: string;
  start: number;
  size: number;
  header: number;
}

async function readBoxes(file: Blob, start: number, end: number): Promise<Box[]> {
  const out: Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    const h = await readBytes(file, pos, 16);
    let size = h.getUint32(0);
    const type = fourcc(h, 4);
    let header = 8;
    if (size === 1) {
      size = Number(h.getBigUint64(8));
      header = 16;
    } else if (size === 0) size = end - pos;
    if (size < header) break;
    out.push({ type, start: pos, size, header });
    pos += size;
  }
  return out;
}

async function child(file: Blob, parent: Box, type: string): Promise<Box | undefined> {
  const boxes = await readBoxes(file, parent.start + parent.header, parent.start + parent.size);
  return boxes.find((b) => b.type === type);
}

async function boxData(file: Blob, b: Box): Promise<DataView> {
  return readBytes(file, b.start + b.header, b.size - b.header);
}

export async function parseMp4(file: Blob): Promise<Mp4VideoInfo | null> {
  try {
    const top = await readBoxes(file, 0, file.size);
    if (!top.some((b) => b.type === 'ftyp' || b.type === 'moov')) return null;
    const moov = top.find((b) => b.type === 'moov');
    if (!moov) return null;
    if (moov.size > 64 * 1024 * 1024) return null;
    const traks = (await readBoxes(file, moov.start + moov.header, moov.start + moov.size)).filter((b) => b.type === 'trak');
    let video: Mp4VideoInfo | null = null;
    let hasAudio = false;
    let audioRate: number | undefined;
    let movieTimescale = 1000;
    const mvhd = await child(file, moov, 'mvhd');
    if (mvhd) {
      const d = await boxData(file, mvhd);
      movieTimescale = d.getUint8(0) === 1 ? d.getUint32(20) : d.getUint32(12);
    }
    for (const trak of traks) {
      const mdia = await child(file, trak, 'mdia');
      if (!mdia) continue;
      const hdlr = await child(file, mdia, 'hdlr');
      if (!hdlr) continue;
      const hd = await boxData(file, hdlr);
      const handler = fourcc(hd, 8);
      const mdhd = await child(file, mdia, 'mdhd');
      if (!mdhd) continue;
      const md = await boxData(file, mdhd);
      const v1 = md.getUint8(0) === 1;
      const timescale = v1 ? md.getUint32(20) : md.getUint32(12);
      const duration = v1 ? Number(md.getBigUint64(24)) : md.getUint32(16);
      if (handler === 'soun') {
        hasAudio = true;
        audioRate = timescale;
        continue;
      }
      if (handler !== 'vide') continue;
      const minf = await child(file, mdia, 'minf');
      const stbl = minf && (await child(file, minf, 'stbl'));
      if (!stbl) continue;
      const stts = await child(file, stbl, 'stts');
      const stsd = await child(file, stbl, 'stsd');
      let codec = 'unknown';
      let width = 0;
      let height = 0;
      if (stsd) {
        const sd = await boxData(file, stsd);
        codec = fourcc(sd, 12);
        width = sd.getUint16(8 + 8 + 24);
        height = sd.getUint16(8 + 8 + 26);
      }
      let frameCount = 0;
      let cfr = true;
      let firstDelta = -1;
      if (stts) {
        const sd = await boxData(file, stts);
        const n = sd.getUint32(4);
        for (let i = 0; i < n; i++) {
          const count = sd.getUint32(8 + i * 8);
          const delta = sd.getUint32(12 + i * 8);
          frameCount += count;
          if (firstDelta < 0) firstDelta = delta;
          // a single trailing different duration is common (last frame) — still CFR for our purposes
          else if (delta !== firstDelta && !(i === n - 1 && count === 1)) cfr = false;
        }
      }
      let startOffsetSec = 0;
      const edts = await child(file, trak, 'edts');
      const elst = edts && (await child(file, edts, 'elst'));
      if (elst) {
        const ed = await boxData(file, elst);
        const ver = ed.getUint8(0);
        const entries = ed.getUint32(4);
        let o = 8;
        let emptyDur = 0;
        for (let i = 0; i < entries; i++) {
          const segDur = ver === 1 ? Number(ed.getBigUint64(o)) : ed.getUint32(o);
          const mediaTime = ver === 1 ? Number(ed.getBigInt64(o + 8)) : ed.getInt32(o + 4);
          o += ver === 1 ? 20 : 12;
          if (mediaTime === -1) emptyDur += segDur / movieTimescale;
          else {
            startOffsetSec = mediaTime / timescale - emptyDur;
            break;
          }
        }
      }
      const durationSec = duration / timescale;
      const fps = firstDelta > 0 ? timescale / firstDelta : frameCount / durationSec;
      video = { timescale, durationSec, frameCount, fps, cfr, startOffsetSec, width, height, codec, hasAudio: false };
    }
    if (video) {
      video.hasAudio = hasAudio;
      video.audioSampleRate = audioRate;
    }
    return video;
  } catch {
    return null;
  }
}

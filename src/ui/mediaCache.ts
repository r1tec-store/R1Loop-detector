import { BrowserFrameExtractor } from '../media/load';

const extractors = new Map<string, BrowserFrameExtractor>();
const thumbs = new Map<string, Promise<{ t: number; img: HTMLImageElement }[]>>();

export function getExtractor(purpose: string, url: string, fps: number, duration: number, size = 128): BrowserFrameExtractor {
  const key = `${purpose}|${url}|${size}`;
  let e = extractors.get(key);
  if (!e) {
    e = new BrowserFrameExtractor(url, fps, duration, size);
    extractors.set(key, e);
  }
  return e;
}

export function releaseMedia(url: string): void {
  for (const [k, e] of extractors) {
    if (k.includes(`|${url}|`)) {
      e.dispose();
      extractors.delete(k);
    }
  }
  thumbs.delete(url);
}

/** Generates timeline thumbnails once per media (progressively reported). */
export function getThumbs(url: string, fps: number, duration: number, count: number, onEach: (list: { t: number; img: HTMLImageElement }[]) => void) {
  let p = thumbs.get(url);
  if (!p) {
    p = (async () => {
      const ex = getExtractor('thumbs', url, fps, duration);
      const list: { t: number; img: HTMLImageElement }[] = [];
      for (let i = 0; i < count; i++) {
        const t = ((i + 0.5) / count) * duration;
        const img = new Image();
        img.src = await ex.thumbnail(t);
        list.push({ t, img });
        onEach([...list]);
      }
      return list;
    })();
    thumbs.set(url, p);
  }
  return p;
}

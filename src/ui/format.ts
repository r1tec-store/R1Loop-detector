export function fmtTime(sec: number, digits = 3): string {
  if (!Number.isFinite(sec)) return '—';
  const sign = sec < 0 ? '-' : '';
  sec = Math.abs(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec - h * 3600 - m * 60;
  const ss = s.toFixed(digits).padStart(digits ? digits + 3 : 2, '0');
  return h ? `${sign}${h}:${String(m).padStart(2, '0')}:${ss}` : `${sign}${m}:${ss}`;
}

/** Parses "1:02.5", "62.5", "00:01:02.500" or a frame reference "f123" (needs fps). */
export function parseTime(s: string, fps?: number): number | null {
  const t = s.trim();
  if (!t) return null;
  if (/^f\d+$/i.test(t) && fps) return Number(t.slice(1)) / fps;
  const parts = t.split(':').map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return null;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function pct(x: number, d = 0): string {
  return `${(x * 100).toFixed(d)}%`;
}

export function num(x: number | undefined | null, d = 3): string {
  return x === undefined || x === null || !Number.isFinite(x) ? '—' : x.toFixed(d);
}

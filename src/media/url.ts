/**
 * URL media acquisition.
 *  - Direct media URLs: fetched in the browser (requires the host to allow CORS).
 *  - Platform URLs (YouTube, Vimeo, ...): only through the optional, separately deployed
 *    backend (server/, FastAPI + yt-dlp). GitHub Pages cannot run yt-dlp.
 */
const PLATFORM = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv|tiktok\.com|instagram\.com|facebook\.com|x\.com|twitter\.com|soundcloud\.com|bilibili\.com)$/i;
const MAX_DIRECT_BYTES = 2 * 1024 * 1024 * 1024;

export function validateUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error('Not a valid URL.');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Only http(s) URLs are supported.');
  return u;
}

export function isPlatformUrl(u: URL): boolean {
  return PLATFORM.test(u.hostname);
}

function fileNameFrom(u: URL, type: string): string {
  const last = decodeURIComponent(u.pathname.split('/').pop() || 'media');
  if (/\.[a-z0-9]{2,5}$/i.test(last)) return last.slice(0, 120);
  const ext = type.includes('webm') ? 'webm' : type.includes('mpeg') ? 'mp3' : type.includes('wav') ? 'wav' : 'mp4';
  return `${last.slice(0, 100) || 'media'}.${ext}`;
}

async function readWithProgress(res: Response, onProgress: (received: number, total: number) => void, limit: number): Promise<Blob> {
  const total = Number(res.headers.get('content-length') || 0);
  if (total > limit) throw new Error('File is larger than the in-browser limit.');
  if (!res.body) return res.blob();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    if (received > limit) {
      await reader.cancel();
      throw new Error('File is larger than the in-browser limit.');
    }
    onProgress(received, total);
  }
  return new Blob(chunks as BlobPart[]);
}

/** Fetches a direct media URL in the browser. Fails clearly when CORS blocks access. */
export async function fetchDirect(u: URL, onProgress: (received: number, total: number) => void, signal?: AbortSignal): Promise<File> {
  let res: Response;
  try {
    res = await fetch(u.toString(), { mode: 'cors', signal, credentials: 'omit' });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new Error(
      'The server did not allow this website to read the file (CORS) or is unreachable. Download it yourself and drop the file here, or use a backend you deploy.',
    );
  }
  if (!res.ok) throw new Error(`Server responded ${res.status} ${res.statusText}`);
  const type = res.headers.get('content-type') || '';
  if (type && !/^(video|audio)\//.test(type) && !/octet-stream/.test(type)) throw new Error(`URL does not point to a media file (content-type: ${type}).`);
  const blob = await readWithProgress(res, onProgress, MAX_DIRECT_BYTES);
  return new File([blob], fileNameFrom(u, type), { type: type || blob.type || 'video/mp4' });
}

// ---------------- optional backend (server/) ----------------
export interface BackendFormat {
  format_id: string;
  ext: string;
  resolution: string | null;
  fps: number | null;
  vcodec: string | null;
  acodec: string | null;
  filesize: number | null;
  tbr: number | null;
  note: string | null;
}
export interface BackendInfo {
  title: string;
  duration: number | null;
  extractor: string;
  formats: BackendFormat[];
}
export interface BackendJob {
  id: string;
  status: 'queued' | 'downloading' | 'merging' | 'done' | 'error' | 'cancelled';
  progress: number;
  downloaded_bytes: number | null;
  total_bytes: number | null;
  speed: number | null;
  eta: number | null;
  error: string | null;
  filename: string | null;
}

function api(base: string, path: string): string {
  return base.replace(/\/+$/, '') + path;
}

function headers(token: string): HeadersInit {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const j = await res.json();
      msg = j.detail || msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export async function backendHealth(base: string, token: string): Promise<{ ok: boolean; version: string; ytdlp: string; ffmpeg: boolean }> {
  return json(await fetch(api(base, '/api/health'), { headers: headers(token) }));
}

export async function backendInfo(base: string, token: string, url: string): Promise<BackendInfo> {
  return json(await fetch(api(base, '/api/info'), { method: 'POST', headers: headers(token), body: JSON.stringify({ url }) }));
}

export async function backendStart(base: string, token: string, url: string, formatId: string, container: 'mp4' | 'webm', confirmRights: boolean): Promise<BackendJob> {
  return json(
    await fetch(api(base, '/api/downloads'), {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ url, format_id: formatId, container, confirm_rights: confirmRights }),
    }),
  );
}

export async function backendJob(base: string, token: string, id: string): Promise<BackendJob> {
  return json(await fetch(api(base, `/api/downloads/${encodeURIComponent(id)}`), { headers: headers(token) }));
}

export async function backendCancel(base: string, token: string, id: string): Promise<void> {
  await fetch(api(base, `/api/downloads/${encodeURIComponent(id)}`), { method: 'DELETE', headers: headers(token) });
}

export async function backendFile(base: string, token: string, job: BackendJob, onProgress: (r: number, t: number) => void, signal?: AbortSignal): Promise<File> {
  const res = await fetch(api(base, `/api/downloads/${encodeURIComponent(job.id)}/file`), { headers: headers(token), signal });
  if (!res.ok) throw new Error(`Backend file fetch failed: ${res.status}`);
  const blob = await readWithProgress(res, onProgress, MAX_DIRECT_BYTES);
  const type = res.headers.get('content-type') || 'video/mp4';
  return new File([blob], job.filename || 'download.mp4', { type });
}

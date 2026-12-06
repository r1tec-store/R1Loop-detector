// Copies the single-threaded FFmpeg.wasm core into public/ so it is self-hosted
// on GitHub Pages (no third-party CDN at runtime, works without COOP/COEP headers).
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'node_modules', '@ffmpeg', 'core', 'dist', 'esm');
const dst = join(root, 'public', 'ffmpeg');
if (!existsSync(src)) { console.warn('[copy-ffmpeg-core] @ffmpeg/core not installed, skipping'); process.exit(0); }
mkdirSync(dst, { recursive: true });
for (const f of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) cpSync(join(src, f), join(dst, f));
console.log('[copy-ffmpeg-core] copied FFmpeg core to public/ffmpeg');

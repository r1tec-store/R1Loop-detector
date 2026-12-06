// GitHub Pages helpers: SPA fallback (404.html maps /<base>/<path> to the hash route) and .nojekyll
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const dist = join(process.cwd(), 'dist');
if (!existsSync(join(dist, 'index.html'))) process.exit(0);
const base = process.env.BASE_PATH ?? '/';
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>R1 Loop Detector</title>
<script>
  // Redirect deep links like ${base}app or ${base}settings to the hash router (${base}#/app)
  (function () {
    var base = ${JSON.stringify(base)};
    var rest = location.pathname.indexOf(base) === 0 ? location.pathname.slice(base.length) : location.pathname.slice(1);
    while (rest.charAt(0) === '/') rest = rest.slice(1);
    while (rest.charAt(rest.length - 1) === '/') rest = rest.slice(0, -1);
    location.replace(base + (rest ? '#/' + rest : '') + location.search);
  })();
</script></head><body>Redirecting…</body></html>`;
writeFileSync(join(dist, '404.html'), html);
writeFileSync(join(dist, '.nojekyll'), '');
console.log('[postbuild] wrote 404.html and .nojekyll for base', base);

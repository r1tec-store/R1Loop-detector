# Deployment

## Website: GitHub Pages (static, no server)

1. Push to `main`. `.github/workflows/deploy.yml` runs `npm ci` (whose postinstall copies the FFmpeg.wasm core into `public/ffmpeg`), then `npm run build` with `BASE_PATH=/<repository name>/`, and deploys `dist/` with `actions/deploy-pages`.
2. In the repository, set **Settings → Pages → Source** to **GitHub Actions** (one time).
3. The site is served at `https://<user>.github.io/<repository>/`.

Routing: the app uses hash routes (`#/analyze`, `#/history`, …), so refreshing any page works. `scripts/postbuild.mjs` also writes a `404.html` that redirects a path-style URL (`/R1Loop-detector/history`) to the matching hash route, and adds a `.nojekyll` file.

The FFmpeg.wasm core (about 31 MB) is served from the same origin as the site. The single-threaded core does not need `SharedArrayBuffer`, so it works without the COOP/COEP headers that GitHub Pages cannot set.

`.github/workflows/ci.yml` runs on every push and PR. It type-checks, installs native ffmpeg, renders the fixtures, runs all tests including the detection benchmark (uploaded as an artifact), and runs the backend tests.

Local production build that matches Pages:

```powershell
$env:BASE_PATH="/R1Loop-detector/"; npm run build; npx vite preview --base /R1Loop-detector/
```

(In Git Bash, prefix the command with `MSYS_NO_PATHCONV=1` so `/R1Loop-detector/` is not rewritten into a Windows path.)

## Optional backend (yt-dlp)

GitHub Pages cannot run it. Deploy it on any container host (Fly.io, Render, a VPS, etc.):

```powershell
cd server
docker build -t r1ld-backend .
docker run -p 8000:8000 -e R1_ALLOWED_ORIGINS=https://<user>.github.io -e R1_API_TOKEN=<random> r1ld-backend
```

It must be served over **HTTPS**, because browsers block requests from an HTTPS page to an HTTP backend. Then enter its URL and token in the website's Settings page. See [API.md](API.md) and `server/.env.example`.

# Optional download backend: API

GitHub Pages only serves static files, so it cannot run yt-dlp. The website works fully without this backend. The backend is needed only for **platform URLs** (sites that yt-dlp supports). Point the website at it in **Settings → Download backend** with a URL and an optional token. The token is stored only in your browser's localStorage.

Source: [`server/app.py`](../server/app.py) (FastAPI). Every endpoint except `/api/health` requires `Authorization: Bearer <R1_API_TOKEN>` when a token is configured.

| Method | Path | Body / response |
|---|---|---|
| GET | `/api/health` | `{ok, version, ytdlp, ffmpeg}` |
| POST | `/api/info` | `{url}` → `{title, duration, extractor, formats:[{format_id, ext, resolution, fps, vcodec, acodec, filesize, tbr, note}]}` (DRM formats omitted) |
| POST | `/api/downloads` | `{url, format_id, container:"mp4"|"webm", confirm_rights:true}` → job |
| GET | `/api/downloads/{id}` | job `{id, status: queued|downloading|merging|done|error|cancelled, progress 0..1, downloaded_bytes, total_bytes, speed, eta, error, filename}` |
| WS | `/api/downloads/{id}/ws?token=…` | pushes the job object every 0.5 s until it finishes |
| GET | `/api/downloads/{id}/file` | the media file (only once status is `done`) |
| DELETE | `/api/downloads/{id}` | cancels a running job, or deletes a finished file |

## Safety measures

- `confirm_rights` must be `true`.
- No cookies, credentials or netrc are used. `allow_unplayable_formats` is off, and DRM-flagged media is refused.
- Only http(s) URLs are accepted. Loopback, private and link-local hosts are rejected. `R1_ALLOWED_DOMAINS` can restrict downloads to an allow-list of domains.
- Job IDs are random 32-character tokens, and every file path is resolved and checked to stay inside the download directory.
- Per-IP rate limit (`R1_RATE_LIMIT_PER_MIN`), concurrency limit (`R1_MAX_CONCURRENT`), file size limit (`R1_MAX_FILESIZE_MB`), and automatic deletion after `R1_FILE_TTL_SECONDS`.
- CORS accepts only the origins in `R1_ALLOWED_ORIGINS`.

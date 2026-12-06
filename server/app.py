"""
R1 Loop Detector — optional download backend (FastAPI + yt-dlp).

GitHub Pages cannot run yt-dlp, so platform URL downloads are offered only through this
separately deployed service. It:
  * lists formats (resolution, codecs, file size) for a URL,
  * downloads a chosen format (merging audio/video with FFmpeg) as a background job,
  * reports progress (REST polling + WebSocket), supports cancellation,
  * serves the finished file to the website (CORS restricted to configured origins),
  * deletes files automatically after a TTL.

Policy: it never bypasses DRM, logins, paywalls or other access controls (no cookies, no
credentials, DRM-flagged formats are refused), requires the user to confirm they are permitted
to download the content, and can be limited to an allow-list of domains.
"""
from __future__ import annotations

import asyncio
import os
import re
import secrets
import shutil
import threading
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

from fastapi import Depends, FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

VERSION = "1.0.0"

# ---------------- configuration (environment variables, see .env.example) ----------------
ALLOWED_ORIGINS = [o.strip() for o in os.getenv("R1_ALLOWED_ORIGINS", "http://localhost:5173").split(",") if o.strip()]
API_TOKEN = os.getenv("R1_API_TOKEN", "")
DOWNLOAD_DIR = Path(os.getenv("R1_DOWNLOAD_DIR", Path(__file__).parent / "downloads")).resolve()
MAX_FILESIZE = int(os.getenv("R1_MAX_FILESIZE_MB", "1024")) * 1024 * 1024
FILE_TTL = int(os.getenv("R1_FILE_TTL_SECONDS", "3600"))
MAX_CONCURRENT = int(os.getenv("R1_MAX_CONCURRENT", "2"))
RATE_LIMIT_PER_MIN = int(os.getenv("R1_RATE_LIMIT_PER_MIN", "30"))
ALLOWED_DOMAINS = [d.strip().lower() for d in os.getenv("R1_ALLOWED_DOMAINS", "").split(",") if d.strip()]

DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)

@asynccontextmanager
async def lifespan(_app: "FastAPI"):
    async def loop() -> None:
        while True:
            cleanup_expired()
            await asyncio.sleep(60)

    task = asyncio.create_task(loop())
    yield
    task.cancel()


app = FastAPI(title="R1 Loop Detector download backend", version=VERSION, lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
    expose_headers=["Content-Length", "Content-Disposition"],
)

# ---------------- security helpers ----------------
_hits: dict[str, list[float]] = {}
_hits_lock = threading.Lock()


def rate_limit(request: Request) -> None:
    ip = request.client.host if request.client else "unknown"
    now = time.time()
    with _hits_lock:
        h = [t for t in _hits.get(ip, []) if now - t < 60]
        if len(h) >= RATE_LIMIT_PER_MIN:
            raise HTTPException(429, "Rate limit exceeded")
        h.append(now)
        _hits[ip] = h


def auth(authorization: Optional[str] = Header(default=None)) -> None:
    if not API_TOKEN:
        return
    if not authorization or not secrets.compare_digest(authorization, f"Bearer {API_TOKEN}"):
        raise HTTPException(401, "Invalid or missing API token")


def validate_url(url: str) -> str:
    url = url.strip()
    if len(url) > 2048:
        raise HTTPException(400, "URL too long")
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        raise HTTPException(400, "Only http(s) URLs are accepted")
    host = p.hostname.lower()
    if host in ("localhost",) or host.endswith(".local") or re.match(r"^(127\.|10\.|192\.168\.|169\.254\.|0\.)", host) or host.startswith("[") :
        raise HTTPException(400, "Private/loopback addresses are not allowed")
    if ALLOWED_DOMAINS and not any(host == d or host.endswith("." + d) for d in ALLOWED_DOMAINS):
        raise HTTPException(403, "Domain not allowed by this server's policy")
    return url


JOB_ID = re.compile(r"^[A-Za-z0-9_-]{16,64}$")


def safe_job_dir(job_id: str) -> Path:
    if not JOB_ID.match(job_id):
        raise HTTPException(400, "Invalid job id")
    d = (DOWNLOAD_DIR / job_id).resolve()
    if DOWNLOAD_DIR not in d.parents:
        raise HTTPException(400, "Invalid path")
    return d


def base_ydl_opts() -> dict[str, Any]:
    # No cookies, no credentials, no netrc: only publicly permitted access.
    return {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "cookiefile": None,
        "usenetrc": False,
        "allow_unplayable_formats": False,  # never touch DRM-protected formats
        "socket_timeout": 30,
        "max_filesize": MAX_FILESIZE,
    }


# ---------------- models ----------------
class InfoRequest(BaseModel):
    url: str = Field(min_length=8, max_length=2048)


class DownloadRequest(BaseModel):
    url: str = Field(min_length=8, max_length=2048)
    format_id: str = Field(default="bv*+ba/b", max_length=200)
    container: str = Field(default="mp4", pattern="^(mp4|webm)$")
    confirm_rights: bool = False


@dataclass
class Job:
    id: str
    url: str
    format_id: str
    container: str
    status: str = "queued"
    progress: float = 0.0
    downloaded_bytes: Optional[int] = None
    total_bytes: Optional[int] = None
    speed: Optional[float] = None
    eta: Optional[int] = None
    error: Optional[str] = None
    filename: Optional[str] = None
    path: Optional[Path] = None
    created: float = field(default_factory=time.time)
    cancel: threading.Event = field(default_factory=threading.Event)

    def public(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "status": self.status,
            "progress": round(self.progress, 4),
            "downloaded_bytes": self.downloaded_bytes,
            "total_bytes": self.total_bytes,
            "speed": self.speed,
            "eta": self.eta,
            "error": self.error,
            "filename": self.filename,
        }


JOBS: dict[str, Job] = {}
_sem = threading.Semaphore(MAX_CONCURRENT)


class Cancelled(Exception):
    pass


def _run_job(job: Job) -> None:
    import yt_dlp  # imported lazily so /api/health works for diagnostics

    with _sem:
        if job.cancel.is_set():
            job.status = "cancelled"
            return
        out_dir = safe_job_dir(job.id)
        out_dir.mkdir(parents=True, exist_ok=True)

        def hook(d: dict[str, Any]) -> None:
            if job.cancel.is_set():
                raise Cancelled()
            if d.get("status") == "downloading":
                job.status = "downloading"
                job.downloaded_bytes = d.get("downloaded_bytes")
                job.total_bytes = d.get("total_bytes") or d.get("total_bytes_estimate")
                job.speed = d.get("speed")
                job.eta = d.get("eta")
                if job.total_bytes:
                    job.progress = min(0.99, (job.downloaded_bytes or 0) / job.total_bytes)
            elif d.get("status") == "finished":
                job.status = "merging"

        opts = base_ydl_opts() | {
            "format": job.format_id,
            "merge_output_format": job.container,
            "outtmpl": str(out_dir / "%(title).80B.%(ext)s"),
            "restrictfilenames": True,
            "progress_hooks": [hook],
        }
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(job.url, download=False)
                if info.get("_has_drm") or any(f.get("has_drm") for f in info.get("formats") or []):
                    raise RuntimeError("This media is DRM-protected; downloading it is not supported.")
                ydl.process_info(info)
            files = [p for p in out_dir.iterdir() if p.is_file() and not p.name.endswith((".part", ".ytdl"))]
            if not files:
                raise RuntimeError("Download produced no file")
            f = max(files, key=lambda p: p.stat().st_size)
            job.path = f
            job.filename = f.name
            job.progress = 1.0
            job.status = "done"
        except Cancelled:
            job.status = "cancelled"
            shutil.rmtree(out_dir, ignore_errors=True)
        except Exception as e:  # noqa: BLE001 - report any yt-dlp failure to the client
            job.status = "error"
            job.error = str(e)[:500]
            shutil.rmtree(out_dir, ignore_errors=True)


def cleanup_expired() -> int:
    now = time.time()
    removed = 0
    for jid, job in list(JOBS.items()):
        if now - job.created > FILE_TTL:
            job.cancel.set()
            shutil.rmtree(DOWNLOAD_DIR / jid, ignore_errors=True)
            JOBS.pop(jid, None)
            removed += 1
    for d in DOWNLOAD_DIR.iterdir():
        if d.is_dir() and now - d.stat().st_mtime > FILE_TTL and d.name not in JOBS:
            shutil.rmtree(d, ignore_errors=True)
            removed += 1
    return removed


# ---------------- routes ----------------
@app.get("/api/health")
def health() -> dict[str, Any]:
    try:
        import yt_dlp

        ytv = yt_dlp.version.__version__
    except Exception:  # noqa: BLE001
        ytv = "missing"
    return {"ok": True, "version": VERSION, "ytdlp": ytv, "ffmpeg": shutil.which("ffmpeg") is not None}


@app.post("/api/info", dependencies=[Depends(auth), Depends(rate_limit)])
def info(req: InfoRequest) -> dict[str, Any]:
    import yt_dlp

    url = validate_url(req.url)
    try:
        with yt_dlp.YoutubeDL(base_ydl_opts()) as ydl:
            data = ydl.extract_info(url, download=False)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(422, f"Could not read media info: {str(e)[:300]}") from e
    formats = []
    for f in data.get("formats") or []:
        if f.get("has_drm"):
            continue
        if f.get("vcodec") == "none" and f.get("acodec") == "none":
            continue
        formats.append(
            {
                "format_id": f.get("format_id"),
                "ext": f.get("ext"),
                "resolution": f.get("resolution") if f.get("vcodec") != "none" else None,
                "fps": f.get("fps"),
                "vcodec": None if f.get("vcodec") == "none" else f.get("vcodec"),
                "acodec": None if f.get("acodec") == "none" else f.get("acodec"),
                "filesize": f.get("filesize") or f.get("filesize_approx"),
                "tbr": f.get("tbr"),
                "note": f.get("format_note"),
            }
        )
    formats.reverse()  # yt-dlp lists worst -> best
    best = {"format_id": "bv*+ba/b", "ext": "mp4", "resolution": "best available", "fps": None, "vcodec": "best", "acodec": "best", "filesize": None, "tbr": None, "note": "best video + best audio (merged)"}
    return {"title": data.get("title") or "media", "duration": data.get("duration"), "extractor": data.get("extractor_key"), "formats": [best, *formats]}


@app.post("/api/downloads", dependencies=[Depends(auth), Depends(rate_limit)])
def start_download(req: DownloadRequest) -> dict[str, Any]:
    if not req.confirm_rights:
        raise HTTPException(400, "You must confirm that you are permitted to download this content")
    url = validate_url(req.url)
    if not re.match(r"^[A-Za-z0-9_+*/\[\]<>=.:,-]+$", req.format_id):
        raise HTTPException(400, "Invalid format selector")
    cleanup_expired()
    job = Job(id=secrets.token_urlsafe(24), url=url, format_id=req.format_id, container=req.container)
    JOBS[job.id] = job
    threading.Thread(target=_run_job, args=(job,), daemon=True).start()
    return job.public()


def _job(job_id: str) -> Job:
    safe_job_dir(job_id)
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "Unknown or expired job")
    return job


@app.get("/api/downloads/{job_id}", dependencies=[Depends(auth)])
def job_status(job_id: str) -> dict[str, Any]:
    return _job(job_id).public()


@app.delete("/api/downloads/{job_id}", dependencies=[Depends(auth)])
def cancel(job_id: str) -> dict[str, Any]:
    job = _job(job_id)
    job.cancel.set()
    if job.status in ("queued",):
        job.status = "cancelled"
    if job.status == "done":
        shutil.rmtree(safe_job_dir(job_id), ignore_errors=True)
        JOBS.pop(job_id, None)
        return {"id": job_id, "status": "deleted"}
    return job.public()


@app.get("/api/downloads/{job_id}/file", dependencies=[Depends(auth)])
def download_file(job_id: str) -> FileResponse:
    job = _job(job_id)
    if job.status != "done" or not job.path:
        raise HTTPException(409, "Download not finished")
    d = safe_job_dir(job_id)
    p = job.path.resolve()
    if d not in p.parents or not p.is_file():
        raise HTTPException(404, "File missing")
    media = "video/webm" if p.suffix == ".webm" else "video/mp4" if p.suffix in (".mp4", ".m4v") else "application/octet-stream"
    return FileResponse(p, media_type=media, filename=p.name)


@app.websocket("/api/downloads/{job_id}/ws")
async def job_ws(ws: WebSocket, job_id: str) -> None:
    if API_TOKEN and ws.query_params.get("token") != API_TOKEN:
        await ws.close(code=4401)
        return
    await ws.accept()
    try:
        while True:
            job = JOBS.get(job_id)
            if not job:
                await ws.send_json({"id": job_id, "status": "error", "error": "unknown job"})
                break
            await ws.send_json(job.public())
            if job.status in ("done", "error", "cancelled"):
                break
            await asyncio.sleep(0.5)
    except WebSocketDisconnect:
        pass
    finally:
        await ws.close()

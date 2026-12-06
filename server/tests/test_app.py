"""Backend tests that do not touch the network (validation, auth, policy, path safety)."""
import importlib
import os

import pytest
from fastapi.testclient import TestClient


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("R1_DOWNLOAD_DIR", str(tmp_path))
    monkeypatch.setenv("R1_API_TOKEN", "secret-token")
    monkeypatch.setenv("R1_ALLOWED_DOMAINS", "example.com")
    import app as appmod

    importlib.reload(appmod)
    return TestClient(appmod.app), appmod


AUTH = {"Authorization": "Bearer secret-token"}


def test_health(client):
    c, _ = client
    r = c.get("/api/health")
    assert r.status_code == 200 and r.json()["ok"] is True


def test_requires_token(client):
    c, _ = client
    assert c.post("/api/info", json={"url": "https://example.com/v.mp4"}).status_code == 401


def test_rejects_private_and_disallowed_hosts(client):
    c, _ = client
    assert c.post("/api/info", json={"url": "http://127.0.0.1/x.mp4"}, headers=AUTH).status_code == 400
    assert c.post("/api/info", json={"url": "file:///etc/passwd"}, headers=AUTH).status_code == 400
    assert c.post("/api/info", json={"url": "https://not-allowed.org/v"}, headers=AUTH).status_code == 403


def test_download_requires_rights_confirmation(client):
    c, _ = client
    r = c.post("/api/downloads", json={"url": "https://example.com/v.mp4", "confirm_rights": False}, headers=AUTH)
    assert r.status_code == 400


def test_job_id_path_traversal_blocked(client):
    c, _ = client
    assert c.get("/api/downloads/..%2F..%2Fetc", headers=AUTH).status_code in (400, 404)
    assert c.get("/api/downloads/short", headers=AUTH).status_code == 400
    assert c.get("/api/downloads/" + "a" * 32, headers=AUTH).status_code == 404


def test_cleanup_removes_expired(client, tmp_path):
    _, m = client
    d = tmp_path / ("x" * 32)
    d.mkdir()
    os.utime(d, (0, 0))
    assert m.cleanup_expired() >= 1
    assert not d.exists()

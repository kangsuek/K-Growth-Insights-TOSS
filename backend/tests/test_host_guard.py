"""Host 헤더 검증(DNS 리바인딩 방어)과 원본 API 키(raw) 조회의 로컬 판정 테스트."""
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app import config
from app.main import app
from app.services import api_keys

client = TestClient(app)
# 백엔드 입장에서 루프백(127.0.0.1)에서 온 요청 — Vite 프록시·Electron 프록시와 같은 조건.
loopback_client = TestClient(app, client=("127.0.0.1", 50000))


@pytest.fixture
def stored_keys(tmp_path, monkeypatch):
    monkeypatch.setattr(api_keys, "_KEYS_PATH", tmp_path / "api_keys.json")
    monkeypatch.setattr(api_keys, "_apply", lambda key, value: None)
    api_keys._save({"NAVER_CLIENT_ID": "naver_id_123456", "NAVER_CLIENT_SECRET": "naver_secret_xyz"})


# --- Host 검증 ---------------------------------------------------------------


def test_allowed_host_passes():
    assert client.get("/api/health", headers={"Host": "localhost:8000"}).status_code == 200
    assert client.get("/api/health", headers={"Host": "127.0.0.1:18100"}).status_code == 200
    assert client.get("/api/health", headers={"Host": "[::1]:8000"}).status_code == 200


def test_foreign_host_rejected():
    resp = client.get("/api/settings/api-keys", headers={"Host": "evil.example"})
    assert resp.status_code == 400


def test_wildcard_disables_host_check(monkeypatch):
    monkeypatch.setattr(config, "ALLOWED_HOSTS", ["*"])
    assert client.get("/api/health", headers={"Host": "192.168.0.10:8000"}).status_code == 200


def test_websocket_foreign_host_rejected():
    with pytest.raises(WebSocketDisconnect) as exc:
        with client.websocket_connect("/ws/realtime", headers={"Host": "evil.example"}) as ws:
            ws.receive_text()
    assert exc.value.code == 1008


# --- raw 키 조회 로컬 판정 -----------------------------------------------------


def _raw(headers: dict | None = None, c: TestClient = loopback_client):
    return c.get("/api/settings/api-keys", params={"raw": "true"}, headers=headers or {})


def test_raw_allowed_from_local_browser_via_vite(stored_keys):
    resp = _raw({"X-Forwarded-Host": "localhost:5173"})
    assert resp.status_code == 200
    assert resp.json()["keys"]["NAVER_CLIENT_ID"] == "naver_id_123456"


def test_raw_allowed_from_electron_proxy(stored_keys):
    # Electron app:// 프록시는 X-Forwarded-Host 없이 루프백에서 직접 들어온다.
    assert _raw().status_code == 200


def test_raw_rejected_via_tailscale_host(stored_keys):
    assert _raw({"X-Forwarded-Host": "mymac.tail1234.ts.net"}).status_code == 403


def test_raw_rejected_with_tailscale_identity_header(stored_keys):
    assert _raw({"Tailscale-User-Login": "someone@example.com"}).status_code == 403


def test_raw_rejected_from_non_loopback_client(stored_keys):
    assert _raw(c=client).status_code == 403


def test_masked_lookup_still_works_remotely(stored_keys):
    resp = loopback_client.get(
        "/api/settings/api-keys", headers={"X-Forwarded-Host": "mymac.tail1234.ts.net"}
    )
    assert resp.status_code == 200
    assert resp.json()["keys"]["NAVER_CLIENT_ID"].startswith("nave*")

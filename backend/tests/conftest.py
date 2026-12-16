"""공용 픽스처: 각 테스트를 격리된 임시 SQLite DB로 실행한다.

app.database.DATABASE_PATH를 임시 파일로 바꿔치기하여 실제 데이터에
영향을 주지 않고 collectors/repository/catalog/엔드포인트를 검증한다.
"""
import sqlite3

import pytest

from app import config, database


@pytest.fixture(autouse=True)
def temp_db(tmp_path, monkeypatch):
    """테스트마다 새 임시 DB 파일을 생성하고 스키마를 초기화한다."""
    db_file = tmp_path / "test.db"
    monkeypatch.setattr(database, "DATABASE_PATH", str(db_file))
    database.init_db()
    yield db_file


@pytest.fixture(autouse=True)
def _reset_scanner_progress():
    """발굴 수집 진행 상태는 모듈 전역이라, 한 테스트가 남긴 in_progress가 다음 테스트의
    수집 시작(try_start)을 막지 않게 매번 idle로 되돌린다."""
    from app.services import scanner
    with scanner._lock:
        scanner._progress.update(status="idle", mode="full", total=0, completed=0, updated=0)
    yield


@pytest.fixture(autouse=True)
def _no_real_realtime_connection(monkeypatch):
    """TestClient가 lifespan을 실행하더라도 실제 토스 WS에 접속하지 않게 막는다."""
    monkeypatch.setattr(config, "TOSS_CLIENT_ID", None)
    monkeypatch.setattr(config, "TOSS_CLIENT_SECRET", None)


@pytest.fixture(autouse=True)
def _api_key_disabled_by_default(monkeypatch):
    """개발자 로컬 .env에 실제 API_KEY가 설정돼 있어도 테스트는 항상 인증 비활성
    상태로 시작한다(그렇지 않으면 헤더를 안 보내는 다른 모든 테스트가 401로 깨진다).
    인증 켠 상태를 검증하는 테스트는 이 값을 개별적으로 monkeypatch한다."""
    monkeypatch.setattr(config, "API_KEY", None)


@pytest.fixture(autouse=True)
def _allow_testclient_host(monkeypatch):
    """TestClient는 Host를 'testserver'로 보내므로 Host 검증 허용 목록에 넣어 둔다."""
    monkeypatch.setattr(config, "ALLOWED_HOSTS", [*config.ALLOWED_HOSTS, "testserver"])


@pytest.fixture(autouse=True)
def _csrf_header_not_required_by_default(monkeypatch):
    """기존 테스트는 X-Requested-With 없이 POST/PUT/DELETE를 보내므로 기본으로 끈다.
    CSRF 방어 자체는 test_host_guard.py에서 켠 상태로 검증한다."""
    monkeypatch.setattr(config, "CSRF_HEADER_REQUIRED", False)


def seed_stock(ticker: str, name: str, type_: str = "STOCK", theme: str | None = None):
    """stocks 테이블에 종목 1건을 삽입하는 헬퍼."""
    with database.get_connection() as conn:
        conn.execute(
            "INSERT INTO stocks (ticker, name, type, theme) VALUES (?, ?, ?, ?)",
            (ticker, name, type_, theme),
        )

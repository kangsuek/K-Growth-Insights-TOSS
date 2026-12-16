"""티커 형식 검증(네이버 URL 경로 조작 방지)과 DB 파일 권한 테스트."""
import os
import stat

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from app import config, database
from app.main import app
from app.services import naver_client

client = TestClient(app)


@pytest.mark.parametrize("code", ["005930", "0142D0", "000660"])
def test_valid_tickers(code):
    assert naver_client.is_valid_ticker(code)


@pytest.mark.parametrize(
    "code", ["../../../news", "005930?x=1#", "@evil.example", "0142d0", "00593", "0059300", "", None]
)
def test_invalid_tickers(code):
    assert not naver_client.is_valid_ticker(code)


def test_invalid_ticker_sends_no_request():
    # 모든 HTTP 요청을 가로채, 잘못된 코드로는 요청 자체가 나가지 않는지 본다.
    with respx.mock(assert_all_called=False) as router:
        route = router.route().mock(return_value=httpx.Response(200, json={}))
        assert naver_client.fetch_stock_basic("../../../news") is None
        assert naver_client.fetch_daily_prices("../x") == []
        assert naver_client.fetch_trading_flow("../x") == []
        assert naver_client.fetch_intraday("../x") == []
        assert naver_client.fetch_stock_fundamentals("../x") is None
        assert naver_client.fetch_etf_fundamentals("../x") is None
        assert naver_client.fetch_etf_holdings("../x") == []
        assert route.call_count == 0


def test_create_stock_rejects_bad_ticker():
    resp = client.post("/api/settings/stocks", json={"ticker": "../news", "name": "x"})
    assert resp.status_code == 400
    assert "6자" in resp.json()["detail"]


def test_validate_ticker_rejects_bad_ticker():
    assert client.get("/api/settings/stocks/0142d0/validate").status_code == 400


def _mode(path) -> int:
    return stat.S_IMODE(os.stat(path).st_mode)


def test_db_file_is_owner_only(temp_db):
    os.chmod(temp_db, 0o644)
    database.init_db()
    assert _mode(temp_db) == 0o600


def test_default_data_dir_is_owner_only(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir(mode=0o755)
    monkeypatch.setattr(config, "DATA_DIR", data_dir)
    monkeypatch.setattr(database, "DATABASE_PATH", str(data_dir / "kgrowth.db"))
    database.init_db()
    assert _mode(data_dir) == 0o700


def test_custom_db_dir_permissions_untouched(tmp_path, monkeypatch):
    shared = tmp_path / "shared"
    shared.mkdir(mode=0o755)
    os.chmod(shared, 0o755)
    monkeypatch.setattr(database, "DATABASE_PATH", str(shared / "kgrowth.db"))
    database.init_db()
    assert _mode(shared) == 0o755
    assert _mode(shared / "kgrowth.db") == 0o600

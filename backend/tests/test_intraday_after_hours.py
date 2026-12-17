"""장 마감 후(NXT 애프터) 상세 분봉 보충 수집 테스트.

네이버는 호출하지 않는다 — _start_intraday_collect를 가짜로 바꿔 호출 여부·인자만 확인한다.
"""
from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from app.database import get_connection
from app.main import app
from app.routers import etfs

TODAY = "2026-12-17"   # 목요일
client = TestClient(app)


def _at(hhmm: str, day: str = TODAY) -> datetime:
    return datetime.fromisoformat(f"{day}T{hhmm}:00+09:00")


@pytest.fixture(autouse=True)
def _setup(monkeypatch):
    etfs._after_hours_last_collect.clear()
    state = {"now": _at("17:00"), "calls": []}
    monkeypatch.setattr(etfs, "_now_kst", lambda: state["now"])

    def fake_start(ticker, check_alerts=True):
        state["calls"].append((ticker, check_alerts))
        return True

    monkeypatch.setattr(etfs, "_start_intraday_collect", fake_start)
    with get_connection() as conn:
        conn.execute("INSERT INTO stocks (ticker, name, type) VALUES ('005930', '삼성전자', 'STOCK')")
        for hhmm in ("09:00", "15:30", "15:40", "16:00"):
            conn.execute(
                """INSERT INTO intraday_prices (ticker, datetime, open_price, high_price,
                   low_price, price, volume) VALUES ('005930', ?, 100, 100, 100, 100, 10)""",
                (f"{TODAY}T{hhmm}:00",),
            )
    return state


def _get(**params):
    return client.get("/api/etfs/005930/intraday", params=params).json()


def test_after_hours_stale_bars_trigger_quiet_collect_without_alerts(_setup):
    body = _get()
    assert _setup["calls"] == [("005930", False)]          # 알림 검사 없이 수집
    assert "background_collect_started" not in body        # 화면 폴링·'수집 중' 표시 없음
    assert body["last_time"] == "16:00"


def test_after_hours_collect_is_rate_limited_per_ticker(_setup):
    _get()
    _setup["now"] = _at("17:00").replace(second=30)
    _get()
    assert len(_setup["calls"]) == 1                       # 60초 안에는 다시 받지 않음
    _setup["now"] = _at("17:01")
    _get()
    assert len(_setup["calls"]) == 2


@pytest.mark.parametrize("now", ["15:00", "20:05", "08:30"])
def test_no_after_hours_collect_outside_window(_setup, now):
    _setup["now"] = _at(now)
    _get()
    assert _setup["calls"] == []


def test_no_after_hours_collect_on_weekend_or_fresh_bars_or_past_date(_setup):
    _setup["now"] = _at("17:00", "2026-12-19")              # 토요일
    _get()
    _setup["now"] = _at("16:01")                            # 마지막 분봉(16:00)이 2분 안
    _get()
    _setup["now"] = _at("17:00", "2026-12-18")
    _get(target_date=TODAY)                                 # 과거 날짜(데이터 있음) 조회
    _setup["now"] = _at("17:00")
    _get(auto_collect=False)
    assert _setup["calls"] == []


def test_batch_after_hours_collect_quietly(_setup):
    body = client.post(
        "/api/etfs/batch-intraday", json={"tickers": ["005930"]},
        headers={"X-Requested-With": "XMLHttpRequest"},
    ).json()["data"]["005930"]
    assert _setup["calls"] == [("005930", False)]
    assert body["background_collect_started"] is False


def test_after_hours_skips_known_non_nxt(_setup, monkeypatch):
    from app.services import premarket
    monkeypatch.setattr(premarket, "is_known_non_nxt", lambda t: t == "005930")
    _get()
    assert _setup["calls"] == []

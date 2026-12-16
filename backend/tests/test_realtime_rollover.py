"""실시간 시세 매니저: 날짜 전환 초기화·기준가(prev_close) 재계산·재계산 요청 테스트.

토스 WS/REST는 호출하지 않는다 — toss_client.get을 가짜로 바꾸고 handle_message를 직접 부른다.
"""
import asyncio
import json
from datetime import datetime, timedelta, timezone

import pytest

from app.database import get_connection
from app.services import realtime
from app.services.realtime import TossRealtimeManager

TODAY = "2026-10-02"
YESTERDAY = "2026-10-01"


KST = timezone(timedelta(hours=9))


def _at(hhmmss, day=TODAY):
    return datetime.fromisoformat(f"{day}T{hhmmss}+09:00")


@pytest.fixture(autouse=True)
def _fixed_today(monkeypatch):
    monkeypatch.setattr(realtime, "_today_kst", lambda: TODAY)
    # 기본은 장 시작 전(08:30) — 1분봉 정합은 정규장 테스트에서 시각을 바꿔 확인한다.
    monkeypatch.setattr(realtime, "_now_kst", lambda: _at("08:30:00"))


def _fake_candles(monkeypatch, candles):
    calls = []

    async def fake_get(path, params=None):
        calls.append((path, params))
        return {"result": {"candles": candles}}

    monkeypatch.setattr(realtime.toss_client, "get", fake_get)
    return calls


def _candle(day, open_=100.0, high=110.0, low=90.0, close=105.0):
    return {
        "timestamp": f"{day}T00:00:00.000+09:00",
        "openPrice": str(open_), "highPrice": str(high), "lowPrice": str(low), "closePrice": str(close),
    }


def _insert_price(ticker, day, close, change_pct):
    with get_connection() as conn:
        conn.execute(
            "INSERT INTO prices (ticker, date, close_price, change_pct) VALUES (?, ?, ?, ?)",
            (ticker, day, close, change_pct),
        )


def _trade_frame(symbol, price, hhmmss="10:00:00"):
    return json.dumps({
        "type": "message",
        "topic": f"trade:kr:{symbol}",
        "data": {"price": str(price), "volume": "10", "timestamp": f"{TODAY}T{hhmmss}.000+09:00"},
    })


def _manager_without_side_effects(monkeypatch):
    manager = TossRealtimeManager()
    monkeypatch.setattr(manager, "broadcast", lambda payload: asyncio.sleep(0))
    monkeypatch.setattr(manager, "_spawn_alert_check", lambda symbol, price: None)
    return manager


# --- 날짜 전환 -------------------------------------------------------------------

def test_trade_on_new_day_resets_yesterdays_quote(monkeypatch):
    manager = _manager_without_side_effects(monkeypatch)
    manager.quotes["000660"] = {
        "symbol": "000660", "trade_date": YESTERDAY,
        "open": 1700.0, "high": 1900.0, "low": 1600.0, "last": 1800.0,
        "prev_close": 1650.0, "updated_at": f"{YESTERDAY}T15:30:00+09:00",
    }

    asyncio.run(manager.handle_message(None, _trade_frame("000660", 1820)))

    quote = manager.quotes["000660"]
    assert quote["trade_date"] == TODAY
    # 어제 시가·고가·저가·기준가가 남지 않고 오늘 첫 체결로 새로 시작한다.
    assert (quote["open"], quote["high"], quote["low"], quote["last"]) == (1820.0, 1820.0, 1820.0, 1820.0)
    assert quote["prev_close"] is None


def test_trade_on_same_day_accumulates(monkeypatch):
    manager = _manager_without_side_effects(monkeypatch)
    asyncio.run(manager.handle_message(None, _trade_frame("000660", 1820)))
    asyncio.run(manager.handle_message(None, _trade_frame("000660", 1850)))
    asyncio.run(manager.handle_message(None, _trade_frame("000660", 1810)))
    quote = manager.quotes["000660"]
    assert (quote["open"], quote["high"], quote["low"], quote["last"]) == (1820.0, 1850.0, 1810.0, 1810.0)


# --- 기준가 우선순위 ---------------------------------------------------------------

def test_prev_close_prefers_db_today_base(monkeypatch):
    # 오늘자 행(종가 1845, +0.65%)이 있으면 KRX 기준가로 역산한 값을 쓴다.
    _insert_price("000660", TODAY, 1845.0, 0.65)
    _insert_price("000660", "2026-09-30", 1783.0, 1.02)
    _fake_candles(monkeypatch, [_candle(TODAY, close=1845.0), _candle(YESTERDAY, close=1828.0)])
    manager = TossRealtimeManager()
    asyncio.run(manager.seed_quote("000660"))
    assert manager.quotes["000660"]["prev_close"] == pytest.approx(1845.0 / 1.0065)


def test_prev_close_uses_toss_previous_candle_when_db_is_stale(monkeypatch):
    # 앱이 꺼져 있어 DB에 10/1·10/2가 없다(9/30만 있음) — 토스 전일봉 10/1 종가를 써야 한다.
    _insert_price("000660", "2026-09-30", 1783.0, 1.02)
    _fake_candles(monkeypatch, [_candle(TODAY, close=1845.0), _candle(YESTERDAY, close=1828.0)])
    manager = TossRealtimeManager()
    asyncio.run(manager.seed_quote("000660"))
    assert manager.quotes["000660"]["prev_close"] == 1828.0


def test_prev_close_before_open_uses_latest_confirmed_candle(monkeypatch):
    # 장 시작 전: 오늘 봉이 아직 없으면 최신 봉 자체가 전일 확정 종가다(시가/고가/저가는 비움).
    _fake_candles(monkeypatch, [_candle(YESTERDAY, close=1828.0), _candle("2026-09-30", close=1783.0)])
    manager = TossRealtimeManager()
    asyncio.run(manager.seed_quote("000660"))
    quote = manager.quotes["000660"]
    assert quote["prev_close"] == 1828.0
    assert quote["open"] is None and quote["last"] is None


def test_prev_close_falls_back_to_db_when_no_candles(monkeypatch):
    _insert_price("000660", "2026-09-30", 1783.0, 1.02)
    _fake_candles(monkeypatch, [])
    manager = TossRealtimeManager()
    asyncio.run(manager.seed_quote("000660"))
    assert manager.quotes["000660"]["prev_close"] == 1783.0


def test_prev_close_is_recomputed_after_catch_up(monkeypatch):
    # 기동 직후엔 DB가 비어 토스 전일봉 기준, 보충 수집으로 오늘자 행이 생기면 KRX 기준가로 바뀐다.
    _fake_candles(monkeypatch, [_candle(TODAY, close=1845.0), _candle(YESTERDAY, close=1828.0)])
    manager = TossRealtimeManager()
    asyncio.run(manager.seed_quote("000660"))
    assert manager.quotes["000660"]["prev_close"] == 1828.0

    _insert_price("000660", TODAY, 1845.0, 0.65)
    asyncio.run(manager.seed_quote("000660"))
    assert manager.quotes["000660"]["prev_close"] == pytest.approx(1845.0 / 1.0065)


def test_seed_ignores_today_daily_candle_ohlc(monkeypatch):
    """토스 오늘 1일봉은 NXT 프리마켓부터 생겨 시간외 가격이 섞일 수 있다 — 기준가에만 쓴다."""
    _fake_candles(monkeypatch, [_candle(TODAY, open_=1800, high=1950, low=1700, close=1840),
                                _candle(YESTERDAY, close=1828.0)])
    manager = TossRealtimeManager()
    asyncio.run(manager.seed_quote("000660"))
    quote = manager.quotes["000660"]
    assert quote["prev_close"] == 1828.0
    assert quote["open"] is None and quote["high"] is None and quote["low"] is None
    assert quote["last"] is None


def test_seed_on_new_day_resets_stale_quote(monkeypatch):
    _fake_candles(monkeypatch, [_candle(YESTERDAY, close=1828.0)])
    manager = TossRealtimeManager()
    manager.quotes["000660"] = {
        "symbol": "000660", "trade_date": YESTERDAY, "open": 1700.0, "high": 1900.0, "low": 1600.0,
        "last": 1828.0, "prev_close": 1650.0, "updated_at": f"{YESTERDAY}T15:30:00+09:00",
    }
    asyncio.run(manager.seed_quote("000660"))
    quote = manager.quotes["000660"]
    assert quote["trade_date"] == TODAY
    assert quote["last"] is None and quote["high"] is None
    assert quote["prev_close"] == 1828.0


# --- 재계산 요청 -------------------------------------------------------------------

def test_request_reconcile_is_noop_when_not_started():
    TossRealtimeManager().request_reconcile()  # 예외 없이 무시


def test_request_reconcile_wakes_loop_from_other_thread():
    async def scenario():
        manager = TossRealtimeManager()
        manager._loop = asyncio.get_running_loop()
        manager._reconcile_event = asyncio.Event()
        await asyncio.to_thread(manager.request_reconcile)
        await asyncio.wait_for(manager._reconcile_event.wait(), timeout=1)
        return manager._reconcile_event.is_set()

    assert asyncio.run(scenario())


# --- NXT 개장 전·애프터 구분 ------------------------------------------------------------

def test_premarket_and_after_trades_only_move_last(monkeypatch):
    """NXT 프리·애프터 체결은 현재가와 구간만 바꾸고 시가/고가/저가·정규장 종가는 건드리지 않는다."""
    manager = _manager_without_side_effects(monkeypatch)
    asyncio.run(manager.handle_message(None, _trade_frame("000660", 1900, "08:10:00")))
    quote = manager.quotes["000660"]
    assert quote["last"] == 1900.0 and quote["session"] == "pre"
    assert quote["open"] is None and quote["high"] is None and quote["low"] is None
    assert quote["regular_last"] is None

    asyncio.run(manager.handle_message(None, _trade_frame("000660", 1820, "09:00:00")))
    asyncio.run(manager.handle_message(None, _trade_frame("000660", 1850, "15:30:59")))
    assert quote["session"] == "regular"
    assert (quote["open"], quote["high"], quote["low"], quote["regular_last"]) == (1820.0, 1850.0, 1820.0, 1850.0)

    asyncio.run(manager.handle_message(None, _trade_frame("000660", 2000, "15:31:00")))
    assert quote["last"] == 2000.0 and quote["session"] == "after"
    assert (quote["open"], quote["high"], quote["low"], quote["regular_last"]) == (1820.0, 1850.0, 1820.0, 1850.0)


def _minute(hhmm, open_, high, low, close, day=TODAY):
    return {"timestamp": f"{day}T{hhmm}:00+09:00", "openPrice": str(open_), "highPrice": str(high),
            "lowPrice": str(low), "closePrice": str(close)}


def _fake_toss(monkeypatch, daily, minute_pages):
    """1d 요청엔 daily, 1m 요청엔 minute_pages를 차례로 돌려준다(최신순 페이지)."""
    calls = []
    pages = list(minute_pages)

    async def fake_get(path, params=None):
        calls.append(dict(params or {}))
        if params.get("interval") == "1d":
            return {"result": {"candles": daily}}
        page = pages.pop(0) if pages else {"candles": [], "nextBefore": None}
        return {"result": page}

    monkeypatch.setattr(realtime.toss_client, "get", fake_get)
    return calls


def test_no_minute_requests_before_open_and_daily_fetched_once(monkeypatch):
    calls = _fake_toss(monkeypatch, [_candle(YESTERDAY, close=1828.0)], [])
    manager = TossRealtimeManager()
    asyncio.run(manager.seed_quote("000660"))
    asyncio.run(manager.seed_quote("000660"))
    assert [c["interval"] for c in calls] == ["1d"]     # 장 전: 1분봉 없음, 1일봉은 하루 1회


def test_minute_reconcile_uses_regular_window_and_pages_back_to_open(monkeypatch):
    """앱을 장중에 켜면 09:00까지 거슬러 받아 정규장 시가를 고정하고, 09:00 이전 NXT 분봉은 버린다."""
    monkeypatch.setattr(realtime, "_now_kst", lambda: _at("10:00:30"))
    calls = _fake_toss(monkeypatch, [_candle(TODAY), _candle(YESTERDAY, close=1828.0)], [
        {"candles": [_minute("10:00", 1830, 1835, 1825, 1832), _minute("09:01", 1815, 1840, 1810, 1830)],
         "nextBefore": f"{TODAY}T09:01:00+09:00"},
        {"candles": [_minute("09:01", 1815, 1840, 1810, 1830), _minute("09:00", 1812, 1820, 1805, 1815),
                     _minute("08:59", 1950, 1990, 1700, 1960)],    # NXT 프리마켓 — 무시
         "nextBefore": f"{TODAY}T08:59:00+09:00"},
    ])
    manager = TossRealtimeManager()
    asyncio.run(manager.seed_quote("000660"))
    quote = manager.quotes["000660"]
    assert quote["open"] == 1812.0
    assert quote["high"] == 1840.0 and quote["low"] == 1805.0
    assert quote["regular_last"] == 1832.0 and quote["last"] == 1832.0 and quote["session"] == "regular"
    minute_calls = [c for c in calls if c["interval"] == "1m"]
    assert len(minute_calls) == 2
    assert minute_calls[0]["before"] == f"{TODAY}T10:00:30+09:00"
    assert minute_calls[1]["before"] == f"{TODAY}T09:01:00+09:00"


def test_minute_reconcile_keeps_after_hours_last_and_stops_after_final(monkeypatch):
    """애프터 체결 중 정합해도 현재가(애프터)는 유지하고, 15:30:59까지만 받으며 최종 정합 후 멈춘다."""
    monkeypatch.setattr(realtime, "_now_kst", lambda: _at("16:00:00"))
    calls = _fake_toss(monkeypatch, [_candle(TODAY), _candle(YESTERDAY, close=1828.0)], [
        {"candles": [_minute("15:30", 1850, 1852, 1848, 1851), _minute("09:00", 1812, 1820, 1805, 1815)],
         "nextBefore": None},
    ])
    manager = _manager_without_side_effects(monkeypatch)
    asyncio.run(manager.handle_message(None, _trade_frame("000660", 1900, "15:45:00")))
    asyncio.run(manager.seed_quote("000660"))
    asyncio.run(manager.seed_quote("000660"))
    quote = manager.quotes["000660"]
    assert quote["last"] == 1900.0 and quote["session"] == "after"
    assert quote["regular_last"] == 1851.0
    assert (quote["open"], quote["high"], quote["low"]) == (1812.0, 1852.0, 1805.0)
    minute_calls = [c for c in calls if c["interval"] == "1m"]
    assert len(minute_calls) == 1 and minute_calls[0]["before"] == f"{TODAY}T15:30:59+09:00"


def test_minute_reconcile_incremental_after_first_sync(monkeypatch):
    now = {"t": _at("10:00:30")}
    monkeypatch.setattr(realtime, "_now_kst", lambda: now["t"])
    calls = _fake_toss(monkeypatch, [_candle(YESTERDAY, close=1828.0)], [
        {"candles": [_minute("10:00", 1830, 1835, 1825, 1832), _minute("09:00", 1812, 1820, 1805, 1815)],
         "nextBefore": None},
        {"candles": [_minute("10:05", 1833, 1860, 1831, 1855)], "nextBefore": None},
    ])
    manager = TossRealtimeManager()
    asyncio.run(manager.seed_quote("000660"))
    now["t"] = _at("10:05:10")
    asyncio.run(manager.seed_quote("000660"))
    quote = manager.quotes["000660"]
    assert quote["high"] == 1860.0 and quote["open"] == 1812.0
    minute_calls = [c for c in calls if c["interval"] == "1m"]
    assert minute_calls[0]["count"] == 200 and minute_calls[1]["count"] == 7   # 10:00→10:05 + 여유 2


def test_final_reconcile_fixes_regular_close_when_closing_tick_was_lost(monkeypatch):
    """15:30 종가 단일가 틱을 놓쳐도 최종 정합에서 마지막 정규장 분봉 종가로 확정한다."""
    monkeypatch.setattr(realtime, "_now_kst", lambda: _at("15:35:00"))
    _fake_toss(monkeypatch, [_candle(YESTERDAY, close=1828.0)], [
        {"candles": [_minute("15:30", 1850, 1852, 1848, 1851), _minute("09:00", 1812, 1820, 1805, 1815)],
         "nextBefore": None},
    ])
    manager = _manager_without_side_effects(monkeypatch)
    asyncio.run(manager.handle_message(None, _trade_frame("000660", 1849, "15:19:59")))
    asyncio.run(manager.seed_quote("000660"))
    assert manager.quotes["000660"]["regular_last"] == 1851.0

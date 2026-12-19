"""NXT 개장 전 1분봉(premarket)과 상세 분봉 응답 병합 테스트.

토스 REST는 호출하지 않는다 — toss_client.get을 가짜로 바꾸고 시각을 고정한다.
"""
from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from app import config
from app.database import get_connection
from app.main import app
from app.services import premarket

TODAY = "2026-12-17"   # 목요일
client = TestClient(app)


def _at(hhmm: str, day: str = TODAY) -> datetime:
    return datetime.fromisoformat(f"{day}T{hhmm}:00+09:00")


def _candle(day: str, hhmm: str, close: float, volume: int = 10) -> dict:
    return {
        "timestamp": f"{day}T{hhmm}:00.000+09:00",
        "openPrice": str(close - 1), "highPrice": str(close + 1),
        "lowPrice": str(close - 2), "closePrice": str(close),
        "volume": str(volume), "currency": "KRW",
    }


# 토스는 최신순으로 준다: 오늘 08:5x 채움 봉 + 프리마켓 봉 + 전날 애프터 봉.
CANDLES = [
    _candle(TODAY, "08:52", 105, 0),
    _candle(TODAY, "08:50", 105, 0),
    _candle(TODAY, "08:49", 105),
    _candle(TODAY, "08:01", 102),
    _candle(TODAY, "08:00", 101),
    _candle("2026-12-16", "19:59", 99),
]


@pytest.fixture(autouse=True)
def _setup(monkeypatch):
    premarket._cache.clear()
    premarket._locks.clear()
    premarket._warm_task = None
    premarket._past_cache.clear()
    premarket._past_failed.clear()
    monkeypatch.setattr(config, "TOSS_CLIENT_ID", "id")
    monkeypatch.setattr(config, "TOSS_CLIENT_SECRET", "secret")
    state = {"now": _at("08:30"), "mono": 1000.0, "calls": [], "candles": CANDLES, "error": None}
    monkeypatch.setattr(premarket, "_now_kst", lambda: state["now"])
    monkeypatch.setattr(premarket, "_mono", lambda: state["mono"])

    async def fake_get(path, params=None):
        state["calls"].append(params)
        if state["error"]:
            raise state["error"]
        return {"result": {"candles": state["candles"]}}

    monkeypatch.setattr(premarket.toss_client, "get", fake_get)
    return state


async def test_filters_premarket_window_and_sorts(_setup):
    bars = await premarket.get_premarket_bars("005930")
    assert [b["datetime"] for b in bars] == [
        f"{TODAY}T08:00:00", f"{TODAY}T08:01:00", f"{TODAY}T08:49:00",
    ]
    assert bars[0] == {
        "datetime": f"{TODAY}T08:00:00", "open_price": 100.0, "high_price": 102.0,
        "low_price": 99.0, "price": 101.0, "volume": 10,
    }
    # 개장 전에는 지금 시각 기준으로 요청한다.
    assert _setup["calls"][0]["before"] == _at("08:30").isoformat()


async def test_cache_refreshes_before_open_and_finalizes_after_open(_setup):
    await premarket.get_premarket_bars("005930")
    await premarket.get_premarket_bars("005930")
    assert len(_setup["calls"]) == 1                 # 30초 안에는 캐시

    _setup["mono"] += premarket.REFRESH_SECONDS
    await premarket.get_premarket_bars("005930")
    assert len(_setup["calls"]) == 2                 # 개장 전에는 30초마다 다시 받음

    _setup["now"] = _at("10:00")
    _setup["mono"] += premarket.REFRESH_SECONDS
    await premarket.get_premarket_bars("005930")
    assert _setup["calls"][2]["before"] == _at("09:00").isoformat()   # 09:00 이전 봉만
    _setup["mono"] += 3600
    await premarket.get_premarket_bars("005930")
    assert len(_setup["calls"]) == 3                 # 09:00 이후 한 번 받으면 그날은 확정


async def test_empty_result_is_cached_for_non_nxt_symbols(_setup):
    _setup["candles"] = [_candle("2026-12-16", "15:30", 99)]   # ETF: 오늘 개장 전 봉 없음
    _setup["now"] = _at("09:30")
    assert await premarket.get_premarket_bars("069500") == []
    _setup["mono"] += 3600
    assert await premarket.get_premarket_bars("069500") == []
    assert len(_setup["calls"]) == 1


async def test_skips_request_when_not_applicable(_setup, monkeypatch):
    _setup["now"] = _at("07:59")
    assert await premarket.get_premarket_bars("005930") == []
    _setup["now"] = _at("08:30", "2026-12-19")                # 토요일
    assert await premarket.get_premarket_bars("005930") == []
    _setup["now"] = _at("08:30")
    assert await premarket.get_premarket_bars("../x") == []   # 잘못된 티커
    monkeypatch.setattr(config, "TOSS_CLIENT_ID", None)
    assert await premarket.get_premarket_bars("005930") == []
    assert _setup["calls"] == []


async def test_error_returns_empty_and_is_not_finalized(_setup):
    _setup["now"] = _at("10:00")
    _setup["error"] = premarket.TossAuthError("키 없음")
    assert await premarket.get_premarket_bars("005930") == []
    _setup["error"] = None
    _setup["mono"] += premarket.REFRESH_SECONDS
    assert len(await premarket.get_premarket_bars("005930")) == 3   # 실패는 확정하지 않고 다시 받음


def _seed_prices_and_intraday(with_today_regular: bool):
    with get_connection() as conn:
        conn.execute(
            "INSERT INTO stocks (ticker, name, type) VALUES ('005930', '삼성전자', 'STOCK')"
        )
        conn.execute(
            """INSERT INTO prices (ticker, date, open_price, high_price, low_price,
               close_price, volume, change_pct)
               VALUES ('005930', '2026-12-16', 100, 100, 100, 100, 1000, 0)"""
        )
        days = [("2026-12-16", "15:30", 100)]
        if with_today_regular:
            days += [(TODAY, "09:00", 106), (TODAY, "09:01", 107)]
        for day, hhmm, price in days:
            conn.execute(
                """INSERT INTO intraday_prices (ticker, datetime, open_price, high_price,
                   low_price, price, volume) VALUES ('005930', ?, ?, ?, ?, ?, 500)""",
                (f"{day}T{hhmm}:00", price, price, price, price),
            )


def test_endpoint_prepends_premarket_to_today_regular_bars(_setup):
    _setup["now"] = _at("09:05")
    _seed_prices_and_intraday(with_today_regular=True)
    body = client.get("/api/etfs/005930/intraday", params={"auto_collect": False}).json()
    assert body["date"] == TODAY
    assert body["premarket_count"] == 3
    assert [r["datetime"][11:16] for r in body["data"]] == ["08:00", "08:01", "08:49", "09:00", "09:01"]
    assert body["first_time"] == "08:00"
    # 개장 전 봉도 전일 종가(100) 대비로 계산한다.
    assert body["data"][0]["change_amount"] == 1.0
    assert body["data"][0]["change_pct"] == 1.0


def test_endpoint_shows_today_premarket_instead_of_previous_day_before_open(_setup):
    _setup["now"] = _at("08:30")
    _seed_prices_and_intraday(with_today_regular=False)
    body = client.get("/api/etfs/005930/intraday", params={"auto_collect": False}).json()
    assert body["date"] == TODAY                      # 직전 거래일 폴백 대신 오늘
    assert body["premarket_count"] == 3
    assert body["count"] == 3
    assert body["data"][-1]["change_pct"] == 5.0


SATURDAY = "2026-12-19"


def test_endpoint_past_target_date_fetches_that_days_premarket_once(_setup):
    # 지난 날짜를 열면 그날 09:00 이전 봉을 토스에서 한 번 받아 저장하고, 다음부터는 DB에서 읽는다.
    _setup["now"] = _at("10:00", SATURDAY)
    _seed_prices_and_intraday(with_today_regular=True)
    params = {"target_date": TODAY, "auto_collect": False}
    body = client.get("/api/etfs/005930/intraday", params=params).json()
    assert body["date"] == TODAY
    assert body["premarket_count"] == 3
    assert [r["datetime"][11:16] for r in body["data"]] == ["08:00", "08:01", "08:49", "09:00", "09:01"]
    assert _setup["calls"][0]["before"] == _at("09:00").isoformat()

    premarket._past_cache.clear()                                # 앱 재시작과 같은 상황
    body = client.get("/api/etfs/005930/intraday", params=params).json()
    assert body["premarket_count"] == 3
    assert len(_setup["calls"]) == 1


def test_endpoint_weekend_fallback_day_shows_its_premarket(_setup):
    # 토요일에 날짜 없이 열면 직전 거래일(목) 분봉으로 폴백하고, 그날 개장 전 분봉도 붙인다.
    _setup["now"] = _at("10:00", SATURDAY)
    _seed_prices_and_intraday(with_today_regular=True)
    body = client.get("/api/etfs/005930/intraday", params={"auto_collect": False}).json()
    assert body["date"] == TODAY
    assert body["premarket_count"] == 3
    assert body["first_time"] == "08:00"


async def test_past_day_without_premarket_is_finalized_empty(_setup):
    _setup["now"] = _at("10:00", SATURDAY)
    _setup["candles"] = [_candle("2026-12-16", "15:30", 99)]   # ETF: 그날 개장 전 봉 없음
    assert await premarket.get_premarket_bars("069500", TODAY) == []
    premarket._past_cache.clear()
    assert await premarket.get_premarket_bars("069500", TODAY) == []
    assert len(_setup["calls"]) == 1                           # 빈 결과도 확정 저장


async def test_past_day_fetch_error_is_retried_later(_setup):
    _setup["now"] = _at("10:00", SATURDAY)
    _setup["error"] = premarket.TossAuthError("키 없음")
    assert await premarket.get_premarket_bars("005930", TODAY) == []
    _setup["error"] = None
    assert await premarket.get_premarket_bars("005930", TODAY) == []   # 잠시는 다시 부르지 않음
    assert len(_setup["calls"]) == 1
    _setup["mono"] += premarket.PAST_RETRY_SECONDS
    assert len(await premarket.get_premarket_bars("005930", TODAY)) == 3


async def test_past_weekend_day_is_not_fetched(_setup):
    _setup["now"] = _at("10:00", "2026-12-21")
    assert await premarket.get_premarket_bars("005930", SATURDAY) == []
    assert _setup["calls"] == []


async def test_today_final_bars_are_stored_and_reused_after_restart(_setup):
    _setup["now"] = _at("10:00")
    assert len(await premarket.get_premarket_bars("005930")) == 3
    premarket._cache.clear()                                    # 앱 재시작
    assert len(await premarket.get_premarket_bars("005930")) == 3
    assert len(_setup["calls"]) == 1
    # 다음 날에는 지난 날짜로 저장분을 읽는다.
    _setup["now"] = _at("10:00", "2026-12-18")
    assert len(await premarket.get_premarket_bars("005930", TODAY)) == 3
    assert len(_setup["calls"]) == 1


async def test_restored_empty_today_is_not_treated_as_non_nxt(_setup):
    # 개장 전 체결만 없는 NXT 종목(전날 애프터 봉은 있음)이 0개로 저장된 뒤 앱을 다시 켜도
    # NXT 미거래로 보지 않아 애프터 보충 수집이 빠지지 않아야 한다.
    _setup["now"] = _at("10:00")
    _setup["candles"] = [_candle("2026-12-16", "19:59", 99)]
    assert await premarket.get_premarket_bars("488280") == []
    premarket._cache.clear()
    assert await premarket.get_premarket_bars("488280") == []
    assert len(_setup["calls"]) == 1
    assert premarket.is_known_non_nxt("488280") is False


async def test_today_before_open_is_not_stored(_setup):
    _setup["now"] = _at("08:30")
    await premarket.get_premarket_bars("005930")
    from app.services import repository
    assert repository.get_premarket_days([("005930", TODAY)]) == {}


async def test_non_nxt_symbol_is_finalized_empty_before_open(_setup):
    # ETF처럼 애프터 체결이 없어 직전 거래일 최신 봉이 15:30 → 개장 전이라도 그날은 확정
    _setup["candles"] = [_candle("2026-12-16", "15:30", 99), _candle("2026-12-16", "15:29", 98)]
    assert await premarket.get_premarket_bars("069500") == []
    _setup["mono"] += 3600
    assert await premarket.get_premarket_bars("069500") == []
    assert len(_setup["calls"]) == 1


async def test_nxt_symbol_without_trades_yet_is_not_finalized(_setup):
    # NXT 종목은 전날 애프터(~20:00) 봉이 있어, 오늘 봉이 아직 없어도 확정하지 않고 다시 받는다
    _setup["now"] = _at("08:00")
    _setup["candles"] = [_candle("2026-12-16", "20:00", 99)]
    assert await premarket.get_premarket_bars("005930") == []
    _setup["mono"] += premarket.REFRESH_SECONDS
    await premarket.get_premarket_bars("005930")
    assert len(_setup["calls"]) == 2


async def test_peek_reads_cache_only_and_warm_fills_it(_setup):
    assert premarket.peek_premarket_bars("005930") == []
    assert _setup["calls"] == []                            # peek은 토스를 부르지 않는다
    premarket.warm_premarket(["005930", "000660", "005930"])
    await premarket._warm_task
    assert [c["symbol"] for c in _setup["calls"]] == ["005930", "000660"]
    assert len(premarket.peek_premarket_bars("005930")) == 3
    premarket.warm_premarket(["005930", "000660"])         # 아직 신선하면 다시 받지 않는다
    assert premarket._warm_task.done()
    assert len(_setup["calls"]) == 2


def _seed_batch_ticker():
    _seed_prices_and_intraday(with_today_regular=True)
    premarket._cache["005930"] = {
        "date": TODAY, "fetched_at": 0, "final": True,
        "bars": [premarket._to_row(c) for c in reversed(CANDLES[2:5])],
    }


def test_batch_prepends_cached_premarket(_setup):
    _setup["now"] = _at("09:05")
    _seed_batch_ticker()
    body = client.post(
        "/api/etfs/batch-intraday", json={"tickers": ["005930"], "auto_collect": False},
        headers={"X-Requested-With": "XMLHttpRequest"},
    ).json()["data"]["005930"]
    assert body["date"] == TODAY
    assert [r["datetime"][11:16] for r in body["data"]] == ["08:00", "08:01", "08:49", "09:00", "09:01"]
    assert set(body["data"][0]) == {"datetime", "price"}    # 배치 행 모양에 맞춤


def test_batch_shows_today_premarket_before_open(_setup):
    _setup["now"] = _at("08:55")
    _seed_prices_and_intraday(with_today_regular=False)
    premarket._cache["005930"] = {
        "date": TODAY, "fetched_at": 1000.0, "final": False,
        "bars": [premarket._to_row(c) for c in reversed(CANDLES[2:5])],
    }
    body = client.post(
        "/api/etfs/batch-intraday", json={"tickers": ["005930"], "auto_collect": False},
        headers={"X-Requested-With": "XMLHttpRequest"},
    ).json()["data"]["005930"]
    assert body["date"] == TODAY
    assert body["count"] == 3


async def test_detail_wait_is_bounded_and_fetch_finishes_in_background(_setup, monkeypatch):
    import asyncio
    release = asyncio.Event()

    async def slow_get(path, params=None):
        await release.wait()
        return {"result": {"candles": CANDLES}}

    monkeypatch.setattr(premarket.toss_client, "get", slow_get)
    assert await premarket.get_premarket_bars_within("005930", timeout=0.05) == []   # 기다리지 않고 캐시(없음)
    release.set()
    await asyncio.gather(*premarket._pending)
    assert len(premarket.peek_premarket_bars("005930")) == 3                       # 조회는 마저 끝나 캐시에 남음


async def test_is_known_non_nxt(_setup):
    assert premarket.is_known_non_nxt("069500") is False          # 조회 전
    _setup["candles"] = [_candle("2026-12-16", "15:30", 99)]
    await premarket.get_premarket_bars("069500")
    assert premarket.is_known_non_nxt("069500") is True
    _setup["candles"] = CANDLES
    await premarket.get_premarket_bars("005930")
    assert premarket.is_known_non_nxt("005930") is False


def test_batch_attaches_stored_premarket_for_past_shown_day(_setup):
    _setup["now"] = _at("10:00", SATURDAY)
    _seed_prices_and_intraday(with_today_regular=True)
    from app.services import repository
    repository.save_premarket_day("005930", TODAY, [premarket._to_row(c) for c in reversed(CANDLES[2:5])])
    body = client.post(
        "/api/etfs/batch-intraday", json={"tickers": ["005930"], "auto_collect": False},
        headers={"X-Requested-With": "XMLHttpRequest"},
    ).json()["data"]["005930"]
    assert body["date"] == TODAY
    assert [r["datetime"][11:16] for r in body["data"]] == ["08:00", "08:01", "08:49", "09:00", "09:01"]
    assert _setup["calls"] == []


async def test_warm_fills_past_shown_day(_setup):
    _setup["now"] = _at("10:00", SATURDAY)
    premarket.warm_premarket(["005930"], {"005930": TODAY})
    await premarket._warm_task
    assert _setup["calls"][0]["before"] == _at("09:00").isoformat()
    assert len(premarket.peek_premarket_bars("005930", TODAY)) == 3
    premarket.warm_premarket(["005930"], {"005930": TODAY})     # 확정분은 다시 받지 않는다
    assert premarket._warm_task.done()
    assert len(_setup["calls"]) == 1


def test_delete_stock_removes_premarket(_setup):
    _seed_prices_and_intraday(with_today_regular=True)
    from app.services import repository
    repository.save_premarket_day("005930", TODAY, [premarket._to_row(CANDLES[2])])
    deleted = repository.delete_stock("005930")
    assert deleted["premarket_prices"] == 1
    assert deleted["premarket_days"] == 1

"""collectors 파싱→저장 테스트: 시세·매매동향·분봉 (respx 모킹 + 임시 DB)."""
import asyncio
from datetime import datetime, timedelta, timezone

import httpx
import pytest
import respx

from app.database import get_connection
from app.services import collectors, naver_client, realtime
from app.timeutil import KST
from tests.conftest import seed_stock


@respx.mock
def test_collect_prices_parses_and_upserts():
    seed_stock("005930", "삼성전자", "STOCK")
    respx.get(f"{naver_client.MSTOCK_BASE}/005930/price").mock(
        return_value=httpx.Response(
            200,
            json=[
                {
                    "localTradedAt": "2026-07-21",
                    "openPrice": "249,000",
                    "highPrice": "264,000",
                    "lowPrice": "243,000",
                    "closePrice": "259,000",
                    "accumulatedTradingVolume": "36,669,691",
                    "fluctuationsRatio": "6.15",
                }
            ],
        )
    )
    assert collectors.collect_prices("005930") == 1
    with get_connection() as conn:
        row = conn.execute(
            "SELECT close_price, volume, change_pct FROM prices WHERE ticker='005930'"
        ).fetchone()
    assert row["close_price"] == 259000.0
    assert row["volume"] == 36669691
    assert row["change_pct"] == 6.15


@respx.mock
def test_collect_prices_idempotent_on_same_date():
    seed_stock("005930", "삼성전자", "STOCK")
    body = [
        {
            "localTradedAt": "2026-07-21",
            "openPrice": "249,000",
            "highPrice": "264,000",
            "lowPrice": "243,000",
            "closePrice": "259,000",
            "accumulatedTradingVolume": "36,669,691",
            "fluctuationsRatio": "6.15",
        }
    ]
    route = respx.get(f"{naver_client.MSTOCK_BASE}/005930/price")
    route.mock(return_value=httpx.Response(200, json=body))
    collectors.collect_prices("005930")
    collectors.collect_prices("005930")  # 재수집
    with get_connection() as conn:
        n = conn.execute("SELECT COUNT(*) FROM prices WHERE ticker='005930'").fetchone()[0]
    assert n == 1  # (ticker,date) upsert라 중복 없음


@respx.mock
def test_collect_trading_flow_parses_signed_values():
    seed_stock("005930", "삼성전자", "STOCK")
    respx.get(f"{naver_client.MSTOCK_BASE}/005930/trend").mock(
        return_value=httpx.Response(
            200,
            json=[
                {
                    "bizdate": "20260721",
                    "individualPureBuyQuant": "-3,654,326",
                    "organPureBuyQuant": "+1,823,763",
                    "foreignerPureBuyQuant": "+1,943,936",
                    "foreignerHoldRatio": "46.62",
                }
            ],
        )
    )
    assert collectors.collect_trading_flow("005930") == 1
    with get_connection() as conn:
        row = conn.execute(
            "SELECT individual_net, institutional_net, foreign_net, foreign_hold_ratio "
            "FROM trading_flow WHERE ticker='005930'"
        ).fetchone()
    assert row["individual_net"] == -3654326
    assert row["institutional_net"] == 1823763
    assert row["foreign_net"] == 1943936
    assert row["foreign_hold_ratio"] == 46.62


@respx.mock
def test_collect_intraday_parses_bars():
    seed_stock("005930", "삼성전자", "STOCK")
    respx.get(f"{naver_client.CHART_BASE}/005930/minute").mock(
        return_value=httpx.Response(
            200,
            json=[
                {
                    "localDateTime": "20260721090000",
                    "openPrice": 247000.0,
                    "highPrice": 249000.0,
                    "lowPrice": 245500.0,
                    "currentPrice": 245500.0,
                    "accumulatedTradingVolume": 672329,
                },
                {
                    "localDateTime": "20260721153000",
                    "openPrice": 258000.0,
                    "highPrice": 259000.0,
                    "lowPrice": 258000.0,
                    "currentPrice": 259000.0,
                    "accumulatedTradingVolume": 100000,
                },
            ],
        )
    )
    assert collectors.collect_intraday("005930") == 2
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT datetime, price, volume FROM intraday_prices "
            "WHERE ticker='005930' ORDER BY datetime"
        ).fetchall()
    assert rows[0]["datetime"] == "2026-07-21T09:00:00"
    assert rows[0]["price"] == 245500.0
    assert rows[-1]["price"] == 259000.0


@respx.mock
def test_collect_prices_empty_returns_zero():
    seed_stock("005930", "삼성전자", "STOCK")
    respx.get(f"{naver_client.MSTOCK_BASE}/005930/price").mock(
        return_value=httpx.Response(200, json=[])
    )
    assert collectors.collect_prices("005930") == 0


def test_collect_stock_does_not_collect_intraday(monkeypatch):
    """분봉은 scheduler의 전용 intraday_collect 잡만 수집한다.

    collect_stock은 interval_collect(10분)·daily_close_collect(15:40)에서도
    쓰이므로, 여기서 분봉까지 같이 수집하면 같은 분봉을 여러 잡이 중복
    호출해 네이버 API를 낭비한다.
    """
    seed_stock("005930", "삼성전자", "STOCK")
    monkeypatch.setattr(collectors, "collect_prices", lambda *a, **k: 0)
    monkeypatch.setattr(collectors, "collect_trading_flow", lambda *a, **k: 0)
    monkeypatch.setattr(collectors, "collect_stock_fundamentals", lambda *a, **k: 0)
    monkeypatch.setattr(collectors, "collect_news", lambda *a, **k: 0)

    called = {"n": 0}
    monkeypatch.setattr(
        collectors, "collect_intraday", lambda *a, **k: called.__setitem__("n", called["n"] + 1)
    )
    collectors.collect_stock("005930")
    assert called["n"] == 0


def _naver_row(day, close, change_pct, volume):
    return {"localTradedAt": day, "openPrice": f"{close:,}", "highPrice": f"{close:,}",
            "lowPrice": f"{close:,}", "closePrice": f"{close:,}",
            "accumulatedTradingVolume": f"{volume:,}", "fluctuationsRatio": str(change_pct)}


def _mock_naver(rows):
    """네이버 일별 시세 응답(최신순)을 고정한다."""
    respx.get(f"{naver_client.MSTOCK_BASE}/005930/price").mock(
        return_value=httpx.Response(200, json=rows))


# 2026-12-15 실측 형태. 장전(프리마켓) 행은 등락률 0인데 시간외 가격이 종가로 온다.
PREOPEN_STOCK = ("175,500", "0.00", "1,152,192")
# ETF 장전 행: 전일 종가 그대로·거래량 0·등락률 0.
PREOPEN_ETF = ("175,200", "0.00", "0")
# 정규장 체결이 반영된 오늘 행(09:01:19 실측: 175,000원·-0.28%).
SESSION = ("175,000", "-0.28", "2,103,691")


def _mock_two_days(today: str, today_row=PREOPEN_STOCK, prev: str = "2026-07-20"):
    """오늘 행(최신) + 전일 확정 행(175,200원)."""
    close, pct, vol = today_row
    _mock_naver([
        {"localTradedAt": today, "openPrice": close, "highPrice": close, "lowPrice": close,
         "closePrice": close, "accumulatedTradingVolume": vol, "fluctuationsRatio": pct},
        _naver_row(prev, 175200, "-0.40", 15354220),
    ])


def _stored_dates():
    with get_connection() as conn:
        return [r["date"] for r in conn.execute(
            "SELECT date FROM prices WHERE ticker='005930' ORDER BY date")]


def _stored_today_close(day="2026-07-21"):
    with get_connection() as conn:
        row = conn.execute("SELECT close_price FROM prices WHERE ticker='005930' AND date=?",
                           (day,)).fetchone()
    return row["close_price"] if row else None


BOTH = ["2026-07-20", "2026-07-21"]
PREV_ONLY = ["2026-07-20"]


@respx.mock
@pytest.mark.parametrize("now, today_row, stored", [
    # 정규장 시작 전 → 오늘 행은 모양과 무관하게 제외(정상 모양이어도)
    (datetime(2026, 7, 21, 8, 26, tzinfo=KST), PREOPEN_STOCK, PREV_ONLY),
    (datetime(2026, 7, 21, 8, 59, 59, tzinfo=KST), PREOPEN_STOCK, PREV_ONLY),
    (datetime(2026, 7, 21, 8, 59, 59, tzinfo=KST), SESSION, PREV_ONLY),
    # 09:00:00 정각부터는 정규장 오늘 행을 저장(실시간 기준가 역산에 쓰인다)
    (datetime(2026, 7, 21, 9, 0, 0, tzinfo=KST), SESSION, BOTH),
    # UTC로 들어와도 KST로 바꿔 판정한다: 07-20 23:59:59Z = 07-21 08:59:59 KST
    (datetime(2026, 7, 20, 23, 59, 59, tzinfo=timezone.utc), SESSION, PREV_ONLY),
    # 07-21 00:00:00Z = 07-21 09:00:00 KST
    (datetime(2026, 7, 21, 0, 0, 0, tzinfo=timezone.utc), SESSION, BOTH),
])
def test_collect_prices_premarket_boundary(now, today_row, stored):
    """정규장 시작(09:00 KST) 전의 오늘 행은 저장하지 않는다.

    회귀 방지: 08시대에 수집하면 프리마켓 가격이 오늘 종가로 저장돼 비교 화면 수익률과
    실시간 기준가(close/(1+0%))가 틀어졌다.
    """
    seed_stock("005930", "삼성전자", "STOCK")
    _mock_two_days("2026-07-21", today_row)

    collectors.collect_prices("005930", now=now)

    assert _stored_dates() == stored


@respx.mock
@pytest.mark.parametrize("today_row", [PREOPEN_STOCK, PREOPEN_ETF])
@pytest.mark.parametrize("now", [
    datetime(2026, 7, 21, 9, 0, 5, tzinfo=KST),    # 장중 주기 수집 첫 회차(second=5)
    datetime(2026, 7, 21, 9, 1, 24, tzinfo=KST),   # 캐시가 장전 값으로 되돌아간 순간
])
def test_collect_prices_skips_preopen_shaped_row_after_open(now, today_row):
    """9시 이후에도 네이버가 내려주는 장전 모양 오늘 행은 저장하지 않는다.

    2026-12-15 실측: 09:01:07까지 전 종목 등락률 0.0%(주식은 프리마켓 가격, ETF는 전일
    종가·거래량 0), 이후에도 요청마다 새 값과 장전 값이 번갈아 왔다.
    """
    seed_stock("005930", "삼성전자", "STOCK")
    _mock_two_days("2026-07-21", today_row)

    collectors.collect_prices("005930", now=now)

    assert _stored_dates() == PREV_ONLY


@respx.mock
def test_preopen_shaped_row_does_not_overwrite_session_row():
    """앞서 받은 정규장 오늘 행을 캐시된 장전 행이 덮어쓰지 않는다(지우지도 않는다)."""
    seed_stock("005930", "삼성전자", "STOCK")
    _mock_two_days("2026-07-21", SESSION)
    collectors.collect_prices("005930", now=datetime(2026, 7, 21, 9, 1, 19, tzinfo=KST))
    assert _stored_today_close() == 175000.0

    respx.reset()
    _mock_two_days("2026-07-21", PREOPEN_STOCK)
    collectors.collect_prices("005930", now=datetime(2026, 7, 21, 9, 1, 24, tzinfo=KST))

    assert _stored_today_close() == 175000.0


@respx.mock
def test_preopen_shaped_row_after_open_removes_stored_preopen_row():
    """9시 이후 장전 응답을 받았을 때 DB의 오늘 행도 장전 모양이면 지운다.

    2026-12-15 09:00:05 실측: 정기 수집이 관심 종목 10개 전부에 장전 행(등락률 0)을
    저장해, 정상 응답이 올 때까지 실시간 기준가가 프리마켓 가격(175,500원)으로 잡혔다.
    """
    seed_stock("005930", "삼성전자", "STOCK")
    with get_connection() as conn:
        conn.execute("INSERT INTO prices (ticker, date, close_price, volume, change_pct) "
                     "VALUES ('005930', '2026-07-21', 175500, 1152192, 0)")
    _mock_two_days("2026-07-21", PREOPEN_STOCK)

    collectors.collect_prices("005930", now=datetime(2026, 7, 21, 9, 0, 5, tzinfo=KST))

    assert _stored_dates() == PREV_ONLY


@respx.mock
def test_collect_prices_keeps_real_unchanged_row():
    """정말로 보합(0%)인 정규장 행 — 종가가 전일과 같고 거래가 있으면 저장한다."""
    seed_stock("005930", "삼성전자", "STOCK")
    _mock_two_days("2026-07-21", ("175,200", "0.00", "3,000,000"))

    collectors.collect_prices("005930", now=datetime(2026, 7, 21, 10, 0, tzinfo=KST))

    assert _stored_dates() == BOTH


@respx.mock
@pytest.mark.parametrize("now", [
    datetime(2026, 7, 25, 8, 30, tzinfo=KST),   # 토요일 오전
    datetime(2026, 7, 25, 14, 0, tzinfo=KST),   # 토요일 오후
    datetime(2026, 10, 9, 8, 30, tzinfo=KST),   # 한글날(금) 오전 — 평일 휴장일
])
def test_collect_prices_weekend_and_holiday_keep_past_rows(now):
    """주말·휴장일엔 오늘 행이 없다 — 직전 거래일까지의 확정 행은 시각과 무관하게 저장한다."""
    seed_stock("005930", "삼성전자", "STOCK")
    last = (now - timedelta(days=1)).date().isoformat()
    before = (now - timedelta(days=2)).date().isoformat()
    _mock_naver([_naver_row(last, 175200, "-0.40", 15354220),
                 _naver_row(before, 175900, "1.00", 15840719)])

    assert collectors.collect_prices("005930", now=now) == 2
    assert _stored_dates() == [before, last]


@respx.mock
def test_collect_prices_premarket_removes_stale_today_row():
    """수정 전 코드(설치된 데스크톱 앱 등)가 저장해 둔 오늘 프리마켓 행은 장 시작 전 수집에서 지운다."""
    seed_stock("005930", "삼성전자", "STOCK")
    with get_connection() as conn:
        conn.execute("INSERT INTO prices (ticker, date, close_price, change_pct) "
                     "VALUES ('005930', '2026-07-21', 175500, 0)")
    _mock_two_days("2026-07-21")

    collectors.collect_prices("005930", now=datetime(2026, 7, 21, 8, 30, tzinfo=KST))

    assert _stored_dates() == ["2026-07-20"]


@respx.mock
def test_collect_prices_premarket_keeps_today_row_when_naver_empty():
    """네이버가 빈 응답(실패)이면 아무것도 지우지 않는다 — 판단 근거 없이 데이터를 잃지 않게."""
    seed_stock("005930", "삼성전자", "STOCK")
    with get_connection() as conn:
        conn.execute("INSERT INTO prices (ticker, date, close_price, change_pct) "
                     "VALUES ('005930', '2026-07-20', 175200, -0.4)")
    _mock_naver([])

    assert collectors.collect_prices("005930", now=datetime(2026, 7, 21, 8, 30, tzinfo=KST)) == 0
    assert _stored_dates() == ["2026-07-20"]


@respx.mock
def test_premarket_collect_lets_realtime_use_toss_prev_candle(monkeypatch):
    """9시 전 수집 뒤 실시간 기준가는 DB 프리마켓 행이 아니라 토스 전일 캔들 종가가 된다.

    예전에는 프리마켓 행(175,500원·0%)이 저장돼 _load_today_base가 175,500을 기준가로
    역산했고, 실시간 등락률이 실제 전일 종가(175,200원) 대비가 아니게 됐다.
    """
    seed_stock("005930", "삼성전자", "STOCK")
    _mock_two_days("2026-07-21")
    collectors.collect_prices("005930", now=datetime(2026, 7, 21, 8, 30, tzinfo=KST))

    monkeypatch.setattr(realtime, "_today_kst", lambda: "2026-07-21")

    async def fake_get(path, params=None):
        # 장 시작 전이라 토스 최신 봉은 전일 확정봉이다.
        return {"result": {"candles": [{
            "timestamp": "2026-07-20T00:00:00.000+09:00", "openPrice": "179700",
            "highPrice": "180300", "lowPrice": "174800", "closePrice": "175200"}]}}

    monkeypatch.setattr(realtime.toss_client, "get", fake_get)
    manager = realtime.TossRealtimeManager()

    assert realtime._load_today_base("005930") is None
    asyncio.run(manager.seed_quote("005930"))
    assert manager.quotes["005930"]["prev_close"] == 175200.0

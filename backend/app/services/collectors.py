"""
Collectors: fetch from the Naver mobile API and upsert into SQLite.

Each collector returns the number of rows written so callers can report
progress. All writes are idempotent upserts keyed on (ticker, date/datetime).
"""
from __future__ import annotations

import logging
import math
from datetime import datetime

from app import config, timeutil
from app.config import PRICE_PAGES, TRADING_FLOW_PAGES
from app.database import get_connection
from app.models import CollectResult
from app.services import naver_client, repository

logger = logging.getLogger(__name__)

# 네이버 일별 시세는 페이지당 최대 60행이라 days를 페이지 수로 환산한다.
_PRICE_PAGE_SIZE = 60


def _premarket_today(now: datetime | None = None) -> str | None:
    """정규장 시작(09:00 KST) 전이면 오늘 날짜(ISO), 아니면 None.

    네이버 일별 시세는 NXT 프리마켓(08:00~)이 열리면 '오늘' 행을 만들어 거래가 얇은
    시간외 가격을 종가로, 등락률을 0으로 내려준다(2026-12-15 08:26 005930 실측:
    전일 175,200원인데 오늘 행 175,500원·0.0%). 이 행이 저장되면 비교·상세 등은
    오늘 종가로, 실시간 매니저는 기준가(close/(1+0%))로 잘못 쓴다.
    정규장 중(09:00~)의 오늘 행은 저장한다 — 실시간 매니저가 그 행의 등락률로 배당락까지
    반영한 기준가를 역산하기 때문이다(realtime._load_today_base). 단 9시 직후에도 장전
    모양 행이 한동안 내려오므로 그런 행은 _is_preopen_shaped로 따로 거른다.
    """
    now = (now or datetime.now(timeutil.KST)).astimezone(timeutil.KST)
    return now.date().isoformat() if now.time() < timeutil.MARKET_OPEN else None


def _is_preopen_shaped(row: dict, prev_close: float | None) -> bool:
    """정규장 체결이 아직 반영되지 않은 '장전 모양' 오늘 행인지.

    09:00이 지나도 네이버는 한동안 장전 행을 계속 내려준다(2026-12-15 4초 간격 실측:
    09:01:07까지 005930·000660·0148J0·069500 모두 등락률 0.0%, 이후 09:01:28까지도 캐시
    서버마다 새 값과 장전 값이 번갈아 왔다). 장전 행은 등락률이 0인데
      - 거래량이 0이거나(ETF: 전일 종가 그대로), 또는
      - 종가가 전일(KRX) 종가와 다르다(주식: NXT 프리마켓 가격).
    정상 행인데 걸리는 경우도 있다: NXT 거래 종목은 네이버 등락률 기준가가 전일 KRX 종가가
    아니라 NXT 시간외 마감가라서(2026-12-15 005930: 175,500원, KRX 종가는 175,200원),
    그 가격에 정확히 머문 순간의 정상 행도 같은 모양이 된다. 배당락일에 기준가로 거래 중인
    행도 마찬가지다. 그래도 그 회차 저장을 건너뛸 뿐이고(DB에 있던 정상 행은 지우지 않음)
    다음 수집에서 다시 받는다.
    """
    if row.get("change_pct") not in (0, 0.0):
        return False
    if not row.get("volume"):
        return True
    return prev_close is not None and row.get("close_price") != prev_close


def collect_prices(ticker: str, pages: int = PRICE_PAGES, days: int | None = None,
                   now: datetime | None = None) -> int:
    # days가 지정되면 그만큼(최소 1페이지) 수집. 원본(collect-all의 days)과 동일 동작.
    if days is not None:
        pages = max(1, math.ceil(days / _PRICE_PAGE_SIZE))
    rows = naver_client.fetch_daily_prices(ticker, pages=pages)
    now = (now or datetime.now(timeutil.KST)).astimezone(timeutil.KST)
    today = now.date().isoformat()
    # 장 시작 전에 생긴 오늘 행(프리마켓 가격)은 저장하지 않는다(_premarket_today 참고).
    premarket = _premarket_today(now) is not None
    skip_date = today if premarket else None
    if not premarket:
        # 장중이어도 체결이 아직 반영되지 않은 장전 모양 오늘 행은 저장하지 않는다 —
        # 앞선 수집에서 받은 정상 행을 캐시된 장전 행이 덮어쓰지 않게 한다.
        today_row = next((r for r in rows if str(r.get("date") or "")[:10] == today), None)
        prev_close = next((r.get("close_price") for r in rows
                           if str(r.get("date") or "")[:10] < today and r.get("close_price")), None)
        if today_row and _is_preopen_shaped(today_row, prev_close):
            logger.info("[collect_prices] %s 오늘 행이 아직 장전 값이라 저장하지 않음", ticker)
            skip_date = today
            # DB에 이미 있는 오늘 행도 장전 모양이면(이전 코드·앞선 수집이 저장) 지운다.
            # 정상 행이면 그대로 둔다 — 캐시된 장전 응답이 정상 행을 지우지 않게.
            with get_connection() as conn:
                stored = conn.execute(
                    "SELECT close_price, volume, change_pct FROM prices "
                    "WHERE ticker = ? AND date = ?", (ticker, today)).fetchone()
                if stored and _is_preopen_shaped(dict(stored), prev_close):
                    conn.execute("DELETE FROM prices WHERE ticker = ? AND date = ?",
                                 (ticker, today))
    params = [
        (
            ticker, r["date"], r["open_price"], r["high_price"],
            r["low_price"], r["close_price"], r["volume"], r["change_pct"],
        )
        for r in rows
        if r.get("date") and str(r["date"])[:10] != skip_date
    ]
    if premarket and rows:
        # 이 수정 전 코드(설치된 데스크톱 앱 등)가 이미 저장한 오늘 프리마켓 행은 정상 행을
        # 받을 때까지 남아 실시간 기준가를 흔든다. 장 시작 전에는 오늘 행이 정상적으로
        # 존재할 수 없으므로 함께 지운다(응답을 받은 경우에만 — 네이버 실패 시엔 건드리지 않음).
        # 장중에 장전 모양 행을 건너뛸 때는 지우지 않는다 — 앞서 받은 정상 행을 지켜야 한다.
        with get_connection() as conn:
            conn.execute("DELETE FROM prices WHERE ticker = ? AND date = ?", (ticker, today))
    if not params:
        return 0
    with get_connection() as conn:
        conn.executemany(
            """
            INSERT INTO prices
                (ticker, date, open_price, high_price, low_price,
                 close_price, volume, change_pct, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(ticker, date) DO UPDATE SET
                open_price=excluded.open_price,
                high_price=excluded.high_price,
                low_price=excluded.low_price,
                close_price=excluded.close_price,
                volume=excluded.volume,
                change_pct=excluded.change_pct,
                updated_at=excluded.updated_at
            """,
            params,
        )
    return len(params)


def collect_trading_flow(ticker: str, pages: int = TRADING_FLOW_PAGES,
                         days: int | None = None) -> int:
    rows = naver_client.fetch_trading_flow(ticker, pages=pages, days=days)
    params = [
        (
            ticker, r["date"], r["individual_net"],
            r["institutional_net"], r["foreign_net"],
            r["foreign_hold_ratio"],
        )
        for r in rows
        if r.get("date")
    ]
    if not params:
        return 0
    with get_connection() as conn:
        conn.executemany(
            """
            INSERT INTO trading_flow
                (ticker, date, individual_net, institutional_net,
                 foreign_net, foreign_hold_ratio, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(ticker, date) DO UPDATE SET
                individual_net=excluded.individual_net,
                institutional_net=excluded.institutional_net,
                foreign_net=excluded.foreign_net,
                foreign_hold_ratio=excluded.foreign_hold_ratio,
                updated_at=excluded.updated_at
            """,
            params,
        )
    return len(params)


def collect_intraday(ticker: str) -> int:
    rows = naver_client.fetch_intraday(ticker)
    params = [
        (
            ticker, r["datetime"], r["open_price"], r["high_price"],
            r["low_price"], r["price"], r["volume"],
        )
        for r in rows
        if r.get("datetime")
    ]
    if not params:
        return 0
    with get_connection() as conn:
        conn.executemany(
            """
            INSERT INTO intraday_prices
                (ticker, datetime, open_price, high_price, low_price,
                 price, volume)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(ticker, datetime) DO UPDATE SET
                open_price=excluded.open_price,
                high_price=excluded.high_price,
                low_price=excluded.low_price,
                price=excluded.price,
                volume=excluded.volume
            """,
            params,
        )
    return len(params)


def collect_stock_fundamentals(ticker: str) -> int:
    data = naver_client.fetch_stock_fundamentals(ticker)
    if not data:
        return 0
    with get_connection() as conn:
        conn.execute(
            """
            INSERT INTO stock_fundamentals
                (ticker, per, pbr, eps, bps, est_per, est_eps,
                 dividend_yield, dividend, foreign_rate, high_52w, low_52w,
                 market_value, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(ticker) DO UPDATE SET
                per=excluded.per, pbr=excluded.pbr, eps=excluded.eps,
                bps=excluded.bps, est_per=excluded.est_per,
                est_eps=excluded.est_eps, dividend_yield=excluded.dividend_yield,
                dividend=excluded.dividend, foreign_rate=excluded.foreign_rate,
                high_52w=excluded.high_52w, low_52w=excluded.low_52w,
                market_value=excluded.market_value, updated_at=excluded.updated_at
            """,
            (
                ticker, data["per"], data["pbr"], data["eps"], data["bps"],
                data["est_per"], data["est_eps"], data["dividend_yield"],
                data["dividend"], data["foreign_rate"], data["high_52w"],
                data["low_52w"], data["market_value"],
            ),
        )
    return 1


def collect_etf_fundamentals(ticker: str) -> int:
    data = naver_client.fetch_etf_fundamentals(ticker)
    if not data:
        return 0
    with get_connection() as conn:
        conn.execute(
            """
            INSERT INTO etf_fundamentals
                (ticker, issuer_name, market_value, nav, total_nav,
                 deviation_rate, total_fee, dividend_yield,
                 return_1m, return_3m, return_1y, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(ticker) DO UPDATE SET
                issuer_name=excluded.issuer_name,
                market_value=excluded.market_value, nav=excluded.nav,
                total_nav=excluded.total_nav,
                deviation_rate=excluded.deviation_rate,
                total_fee=excluded.total_fee,
                dividend_yield=excluded.dividend_yield,
                return_1m=excluded.return_1m, return_3m=excluded.return_3m,
                return_1y=excluded.return_1y, updated_at=excluded.updated_at
            """,
            (
                ticker, data["issuer_name"], data["market_value"], data["nav"],
                data["total_nav"], data["deviation_rate"], data["total_fee"],
                data["dividend_yield"], data["return_1m"], data["return_3m"],
                data["return_1y"],
            ),
        )
    return 1


def collect_etf_holdings(ticker: str) -> int:
    rows = naver_client.fetch_etf_holdings(ticker)
    params = [
        (ticker, r["seq"], r["item_code"], r["item_name"], r["weight"])
        for r in rows
        if r.get("seq") is not None
    ]
    if not params:
        return 0
    with get_connection() as conn:
        # 구성종목은 순위·편입이 바뀌므로 전체 삭제 후 재삽입한다.
        conn.execute("DELETE FROM etf_holdings WHERE ticker = ?", (ticker,))
        conn.executemany(
            """
            INSERT INTO etf_holdings
                (ticker, seq, item_code, item_name, weight, updated_at)
            VALUES (?, ?, ?, ?, ?, datetime('now'))
            """,
            params,
        )
    return len(params)


def collect_news(ticker: str) -> int:
    """종목명으로 네이버 검색 API 뉴스를 수집해 upsert. 키 미설정 시 0.

    link를 종목 내 고유키로 삼아 재수집 시 중복 없이 최신 제목/요약을 갱신한다.
    """
    if not config.naver_search_enabled():
        return 0
    stock = repository.get_stock(ticker)
    if not stock:
        return 0
    rows = naver_client.fetch_news(stock["name"], display=config.NEWS_DISPLAY)
    params = [
        (ticker, r["title"], r["link"], r["description"], r["pub_date"])
        for r in rows
        if r.get("title") and r.get("link")
    ]
    if not params:
        return 0
    with get_connection() as conn:
        conn.executemany(
            """
            INSERT INTO news (ticker, title, link, description, pub_date, updated_at)
            VALUES (?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(ticker, link) DO UPDATE SET
                title=excluded.title, description=excluded.description,
                pub_date=excluded.pub_date, updated_at=excluded.updated_at
            """,
            params,
        )
    return len(params)


def collect_stock(ticker: str, days: int | None = None) -> CollectResult:
    """Collect all datasets for a single ticker (STOCK/ETF에 따라 펀더멘털 분기).

    days가 주어지면 그 일수만큼 일별 시세를 수집한다(원본 collect-all과 동일).

    분봉은 여기서 수집하지 않는다. scheduler의 전용 intraday_collect 잡(기본 1분
    주기)만 분봉을 수집한다 — 이 함수가 쓰이는 interval_collect(10분)·
    daily_close_collect(15:40)에서도 같이 수집하면 같은 분봉을 여러 잡이 중복
    호출해 네이버 API를 불필요하게 낭비한다.
    """
    result = CollectResult(ticker=ticker)
    try:
        result.prices = collect_prices(ticker, days=days)
        result.trading_flow = collect_trading_flow(ticker, days=days)

        # 이미 동기화된 stocks.type으로 주식/ETF 펀더멘털을 분기 수집한다.
        stock = repository.get_stock(ticker)
        if stock and stock.get("type") == "ETF":
            result.fundamentals = collect_etf_fundamentals(ticker)
            result.holdings = collect_etf_holdings(ticker)
        else:
            result.fundamentals = collect_stock_fundamentals(ticker)

        # 검색 API 키가 설정된 경우에만 뉴스 수집(그레이스풀).
        result.news = collect_news(ticker)
    except Exception as exc:  # noqa: BLE001 - report per-ticker, keep going
        logger.error("collect_stock(%s) failed: %s", ticker, exc, exc_info=True)
        result.ok = False
        result.error = str(exc)
    return result

"""이식된 프론트가 사용하는 /api/etfs 계약. 내부적으로 repository·insights 재사용.

프론트(ETFWeeklyReport)는 종목을 /etfs 경로로 조회하므로, 기존 /api/stocks와
동일 데이터를 이 계약 형태로 제공한다. (주식·ETF 모두 포함)
"""
from __future__ import annotations

import asyncio
import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, time, timedelta

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from app import config, timeutil
from app.services import (
    ai_prompt, alerts, collectors, comparison, insights, metrics, naver_client, premarket, repository,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/etfs", tags=["etfs"])

# 분봉 백그라운드 수집 상태(중복 실행 방지). 프론트는 background_collect_started가
# 참인 동안 3초 간격으로 폴링해 수집 완료를 감지한다.
_intraday_collecting: set[str] = set()
_intraday_lock = threading.Lock()


# NXT 애프터(15:40~20:00) 동안 상세 화면이 분봉을 다시 받는 구간과, 마지막 분봉이 이만큼 지났으면 보충한다.
AFTER_HOURS_REFRESH_START = time(15, 41)
AFTER_HOURS_REFRESH_END = time(20, 1)
AFTER_HOURS_STALE = timedelta(minutes=2)
# 애프터 체결이 없는 종목(대부분의 ETF)은 마지막 분봉이 15:30에 머물러 늘 '오래됨'이라, 종목당 최소 간격을 둔다.
AFTER_HOURS_MIN_INTERVAL = timedelta(seconds=60)
_after_hours_last_collect: dict[str, datetime] = {}


def _now_kst() -> datetime:
    return datetime.now(timeutil.KST)


def _needs_after_hours_refresh(rows: list[dict], now: datetime) -> bool:
    """장 마감 뒤(평일 15:41~20:00) 마지막 분봉이 오래됐으면 True.

    스케줄러 분봉 수집은 장중(09~15시대)에만 돌아, 그 뒤 애프터 분봉은 상세 화면을 보는 종목만
    여기서 하나씩 보충한다(관심종목 전체 수집·알림을 애프터까지 늘리지 않기 위함).
    """
    if now.weekday() >= 5 or not (AFTER_HOURS_REFRESH_START <= now.time() < AFTER_HOURS_REFRESH_END):
        return False
    if not rows:
        return False   # 데이터가 아예 없으면 기존 경로(auto_collect)가 수집한다
    last = datetime.fromisoformat(rows[-1]["datetime"]).replace(tzinfo=timeutil.KST)
    return now - last > AFTER_HOURS_STALE


def _merge_premarket(
    actual_date: str | None, rows: list[dict], premarket_rows: list[dict] | None
) -> tuple[str | None, list[dict], int]:
    """오늘 NXT 개장 전 분봉을 분봉 목록에 합친다 → (날짜, 행, 개장 전 봉 수).

    오늘 분봉이 있으면 앞에 붙이고, 오늘 정규장 분봉이 아직 없으면(09:00 전) 직전 거래일 폴백 대신
    오늘 개장 전 분봉만 쓴다. premarket_rows의 열은 rows에 맞춘다(배치는 datetime·price만).
    """
    if not premarket_rows:
        return actual_date, rows, 0
    pre_date = premarket_rows[0]["datetime"][:10]
    keys = list(rows[0].keys()) if rows else list(premarket_rows[0].keys())
    pre = [{k: r.get(k) for k in keys} for r in premarket_rows]
    if actual_date == pre_date:
        return actual_date, pre + rows, len(pre)
    if actual_date is None or actual_date < pre_date:
        return pre_date, pre, len(pre)
    return actual_date, rows, 0


def _maybe_after_hours_collect(ticker: str, rows: list[dict], now: datetime) -> None:
    """장 마감 후 오래된 분봉을 조용히 보충한다(종목당 최소 간격).

    보충 뒤 목표가 알림도 검사한다 — 장 전·애프터(NXT) 가격에도 알림을 받는다(실시간 체결 알림과 같은 기준).
    """
    if not _needs_after_hours_refresh(rows, now) or premarket.is_known_non_nxt(ticker):
        return   # NXT 미거래 종목(대부분 ETF)은 애프터 분봉이 생기지 않아 다시 받을 필요가 없다
    last = _after_hours_last_collect.get(ticker)
    if last is None or now - last >= AFTER_HOURS_MIN_INTERVAL:
        _after_hours_last_collect[ticker] = now
        _start_intraday_collect(ticker)


def _start_intraday_collect(ticker: str) -> bool:
    """분봉 백그라운드 수집을 시작한다. 이미 수집 중이면 새로 시작하지 않는다.

    반환값은 "수집이 진행 중인가"이며, 새로 시작했든 이미 돌고 있든 True다.
    """
    with _intraday_lock:
        if ticker in _intraday_collecting:
            return True
        _intraday_collecting.add(ticker)

    def _run() -> None:
        try:
            collectors.collect_intraday(ticker)
            alerts.check_price_rules_after_intraday_collect(ticker)
        except Exception as exc:  # noqa: BLE001 - 로깅 후 상태만 해제
            logger.warning("분봉 백그라운드 수집 실패(%s): %s", ticker, exc)
        finally:
            with _intraday_lock:
                _intraday_collecting.discard(ticker)

    threading.Thread(target=_run, daemon=True).start()
    return True


def _intraday_response(
    ticker: str,
    target_date: str | None,
    auto_collect: bool,
    force_refresh: bool,
    premarket_rows: list[dict] | None = None,
) -> dict:
    """프론트 계약(ETFWeeklyReport)과 동일한 분봉 응답을 구성한다.

    당일 분봉이 없으면 repository가 가장 최근 거래일로 폴백하므로, 직전 거래일
    데이터가 그대로 표시된다. 데이터가 아예 없거나 force_refresh면 백그라운드
    수집을 트리거하고 background_collect_started 플래그를 실어 보낸다.

    premarket_rows(오늘 NXT 개장 전 분봉, premarket 모듈)가 있으면 오늘 분봉 앞에 붙인다.
    오늘 정규장 분봉이 아직 없으면(09:00 전) 직전 거래일 폴백 대신 오늘 개장 전 분봉만 돌려준다.
    """
    actual_date, rows = repository.get_intraday_dated(ticker, target_date)
    actual_date, rows, premarket_count = _merge_premarket(actual_date, rows, premarket_rows)

    # 전일 종가 대비 변동(전일비·상승률)을 계산해 막대 색상·툴팁·% 축에 쓰이게 한다.
    prev_close = repository.close_before(ticker, actual_date) if actual_date else None
    for r in rows:
        if prev_close is not None and r.get("price") is not None:
            r["change_amount"] = round(r["price"] - prev_close, 2)
            if prev_close:
                r["change_pct"] = round((r["price"] - prev_close) / prev_close * 100, 2)

    bg_started = False
    now = _now_kst()
    if auto_collect and (not rows or force_refresh):
        bg_started = _start_intraday_collect(ticker)
    elif auto_collect and target_date in (None, now.date().isoformat()):
        # 애프터 보충은 조용히 돌린다 — background_collect_started를 싣지 않아 화면이 3초 폴링·'수집 중' 표시를
        # 하지 않고, 다음 자동 갱신 때 새 분봉이 반영된다.
        _maybe_after_hours_collect(ticker, rows, now)

    if not rows:
        return {
            "ticker": ticker,
            "date": actual_date,
            "data": [],
            "count": 0,
            "first_time": None,
            "last_time": None,
            "background_collect_started": bg_started,
            "message": (
                "분봉 데이터 수집 중입니다. 잠시 후 자동으로 갱신됩니다."
                if bg_started
                else "데이터 없음 (장 마감 또는 휴장일)"
            ),
        }

    first_time = rows[0]["datetime"].split("T")[1][:5]
    last_time = rows[-1]["datetime"].split("T")[1][:5]
    response = {
        "ticker": ticker,
        "date": actual_date,
        "data": rows,
        "count": len(rows),
        "first_time": first_time,
        "last_time": last_time,
        "premarket_count": premarket_count,
    }
    if bg_started:
        response["background_collect_started"] = True
    return response


def _price_out(row: dict) -> dict:
    """repository 시세 행 → 프론트 PriceData 형태(daily_change_pct 포함)."""
    return {
        "date": row.get("date"),
        "open_price": row.get("open_price"),
        "high_price": row.get("high_price"),
        "low_price": row.get("low_price"),
        "close_price": row.get("close_price"),
        "volume": row.get("volume"),
        "daily_change_pct": row.get("change_pct"),
    }


def _news_out(row: dict) -> dict:
    """repository 뉴스 행 → 프론트 News 형태."""
    return {
        "date": (row.get("pub_date") or "")[:10] or None,
        "published_at": row.get("pub_date"),
        "title": row.get("title"),
        "url": row.get("link"),
        "source": "",
        "relevance_score": None,
    }


@router.get("/")
def list_etfs():
    """추적 종목 목록(주식·ETF, 구매정보 포함). 대시보드·포트폴리오에 사용."""
    stocks = repository.list_stocks_full()
    return [
        {
            "ticker": s["ticker"],
            "name": s["name"],
            "type": s.get("type", "STOCK"),
            "theme": s.get("theme"),
            "purchase_date": s.get("purchase_date"),
            "purchase_price": s.get("purchase_price"),
            "quantity": s.get("quantity"),
            "search_keyword": s.get("search_keyword"),
            "relevance_keywords": s.get("relevance_keywords"),
        }
        for s in stocks
    ]


class BatchSummaryRequest(BaseModel):
    tickers: list[str] = Field(..., max_length=50)
    price_days: int = Field(default=5, ge=1, le=365)
    news_limit: int = Field(default=5, ge=1, le=100)


# MACD(최소 35일)·RSI Wilder 스무딩이 수렴할 만큼 넉넉한 로컬 조회 창.
# 네이버 API를 추가로 부르지 않고 이미 매일 쌓인 prices 테이블만 읽는다.
SIGNAL_LOOKBACK_DAYS = 250


@router.post("/batch-summary")
def batch_summary(req: BatchSummaryRequest):
    """대시보드 카드용 종목별 요약 배치 조회.

    티커마다 쿼리를 반복하지 않고(N+1) 시세/매매동향/뉴스/신호계산용 시세 각각 한 번씩,
    총 4번의 쿼리로 전체 티커 결과를 가져온다(repository.*_batch).
    """
    prices_by_ticker = repository.get_prices_batch(req.tickers, req.price_days)
    flow_by_ticker = repository.get_trading_flow_batch(req.tickers, days=1)
    news_by_ticker = repository.get_news_batch(req.tickers, req.news_limit)
    # 오늘의 신호(대시보드 카드용): 발굴 카탈로그 딥수집 범위 밖 종목도 로컬 시세만으로 판정.
    signal_prices_by_ticker = repository.get_prices_batch(req.tickers, SIGNAL_LOOKBACK_DAYS)

    out: dict[str, dict] = {}
    for ticker in req.tickers:
        prices_asc = prices_by_ticker.get(ticker, [])          # 오래된→최신
        prices_desc = [_price_out(p) for p in reversed(prices_asc)]  # 최신→오래된
        # 주간 수익률: 발굴·인사이트와 같은 기준(네이버 W1 = 7일 전)을 쓰도록 공용 함수 사용.
        weekly_return = metrics.weekly_return(prices_desc)

        flow = flow_by_ticker.get(ticker, [])
        latest_flow = None
        if flow:
            f = flow[-1]
            latest_flow = {
                "date": f.get("date"),
                "individual_net": f.get("individual_net"),
                "institutional_net": f.get("institutional_net"),
                "foreign_net": f.get("foreign_net"),
            }

        news = news_by_ticker.get(ticker, [])
        signal_closes = [p["close_price"] for p in signal_prices_by_ticker.get(ticker, [])
                          if p.get("close_price")]
        out[ticker] = {
            "ticker": ticker,
            "latest_price": prices_desc[0] if prices_desc else None,
            "prices": prices_desc,
            "weekly_return": weekly_return,
            "latest_trading_flow": latest_flow,
            "latest_news": [_news_out(n) for n in news],
            "macd_cross_signal": metrics.macd_cross_signal(signal_closes),
            "rsi_zone_entered": metrics.rsi_zone_entered(signal_closes),
            "weekly_macd": metrics.weekly_macd(signal_closes),
        }
    return {"data": out}


class BatchIntradayRequest(BaseModel):
    tickers: list[str] = Field(..., max_length=50)
    auto_collect: bool = True


@router.post("/batch-intraday")
async def batch_intraday(req: BatchIntradayRequest):
    """대시보드 히트맵 스파크라인용 여러 종목 당일 분봉 배치 조회.

    이미 스케줄러가 추적 종목 전체의 분봉을 주기 수집하므로(intraday_collect 잡),
    데이터가 없는 종목(신규 등록 등)만 골라 백그라운드 수집을 트리거한다.
    NXT 개장 전 분봉(오늘 또는 지난 표시 날짜)은 메모리·DB에 있는 것만 붙이고(premarket.peek), 응답 뒤 나머지를
    백그라운드로 받아 다음 갱신부터 보이게 한다. 장 마감 후에는 오래된 종목의 애프터 분봉을 조용히 보충한다.
    """
    result = await asyncio.to_thread(repository.get_intraday_dated_batch, req.tickers)
    now = _now_kst()
    today = now.date().isoformat()
    # 지난 날짜(주말에 보는 금요일 등) 분봉을 보여 주는 종목은 그 날짜의 저장된 개장 전 분봉을 붙인다.
    shown_days = {t: result.get(t, (None, []))[0] for t in req.tickers}
    await premarket.load_stored([(t, d) for t, d in shown_days.items() if d and d < today])
    out: dict[str, dict] = {}
    for ticker in req.tickers:
        day, rows = result.get(ticker, (None, []))
        pre = premarket.peek_premarket_bars(ticker)   # 오늘(개장 전이면 직전 거래일 대신 오늘이 보인다)
        if not pre and day and day < today:
            pre = premarket.peek_premarket_bars(ticker, day)
        day, rows, _ = _merge_premarket(day, rows, pre)
        bg_started = _start_intraday_collect(ticker) if (req.auto_collect and not rows) else False
        if req.auto_collect and rows:
            _maybe_after_hours_collect(ticker, rows, now)
        out[ticker] = {
            "date": day,
            "data": rows,
            "count": len(rows),
            "background_collect_started": bg_started,
        }
    premarket.warm_premarket(req.tickers, shown_days)
    return {"data": out}


class PromptStock(BaseModel):
    ticker: str
    name: str


class MultiPromptRequest(BaseModel):
    stocks: list[PromptStock] = Field(..., max_length=20)


@router.post("/ai-prompt-multi")
def get_ai_prompt_multi(body: MultiPromptRequest):
    """복수 종목 통합 비교 분석 프롬프트 생성(LLM 호출 없이 프롬프트만 반환).

    각 종목의 DB 데이터를 RAG context로 결합한다. 고정 경로이므로 /{ticker} 앞에 둔다.
    """
    stocks = [s.model_dump() for s in body.stocks]
    if len(stocks) < 2:
        raise HTTPException(status_code=400, detail="통합 분석은 2개 이상의 종목이 필요합니다")
    return {"stocks": stocks, "prompt": ai_prompt.get_multi_prompt(stocks)}


@router.get("/compare")
def compare_etfs(
    tickers: str = Query(..., description="쉼표 구분 종목 코드(2~20개)"),
    start_date: str | None = Query(None),
    end_date: str | None = Query(None),
):
    """여러 종목 비교: 정규화 가격·통계·상관관계."""
    ticker_list = [t.strip() for t in tickers.split(",") if t.strip()]
    if len(ticker_list) < 2:
        raise HTTPException(status_code=400, detail="비교하려면 최소 2개 종목이 필요합니다")
    return comparison.compare(ticker_list[:20], start_date, end_date)


# --- 상세(ETFDetail) 읽기 — 고정 경로 뒤에 배치 -------------------------------

@router.get("/{ticker}")
def get_etf(ticker: str):
    # 상세 화면은 구매 정보(매입가·수량·구매일)도 함께 쓴다. 가격 차트·분봉의
    # 매입가 기준선, 매입가 카드, 수익률·평가금액이 모두 이 값에 달려 있다.
    stock = repository.get_stock_full(ticker)
    if not stock:
        raise HTTPException(status_code=404, detail="종목을 찾을 수 없습니다")
    return {
        "ticker": stock["ticker"],
        "name": stock["name"],
        "type": stock.get("type", "STOCK"),
        "theme": stock.get("theme"),
        "purchase_date": stock.get("purchase_date"),
        "purchase_price": stock.get("purchase_price"),
        "quantity": stock.get("quantity"),
    }


@router.get("/{ticker}/prices")
def get_etf_prices(
    ticker: str,
    start_date: str | None = Query(None),
    end_date: str | None = Query(None),
    days: int = Query(60, ge=1, le=1000),
    auto_collect: bool = Query(True),
):
    # 기간(start/end)이 오면 그 범위, 아니면 최근 days일. 최신순(DESC)으로 반환.
    if start_date or end_date:
        if auto_collect and start_date:
            _ensure_coverage("prices", ticker, start_date,
                             repository.prices_earliest_date(ticker),
                             lambda n: collectors.collect_prices(ticker, days=n))
        rows = repository.get_prices_range(ticker, start_date, end_date)
    else:
        rows = repository.get_prices(ticker, days=days)  # 오래된→최신
    return [_price_out(p) for p in reversed(rows)]


# 기간 조회 백필: 종목별로 이미 시도한 가장 이른 start_date를 기억해 중복 수집 방지.
# (API가 더 과거를 안 주는 경우 매 요청마다 재수집하는 것을 막는다.) 종류별로 분리.
_backfilled: dict[str, dict[str, str]] = {"prices": {}, "flow": {}}
_backfill_lock = threading.Lock()


def _ensure_coverage(kind: str, ticker: str, start_date: str,
                     earliest: str | None, collect) -> None:
    """보유 데이터가 start_date를 못 덮으면 그만큼 과거 이력을 백필 수집한다.

    시세·매매동향 모두 한 번의 수집으로는 최근 구간만 채워져, 기간을 길게 잡으면
    차트가 짧게 나온다(두 차트는 정렬되어야 함). 부족분을 collect(days)로 채운다.
    """
    from datetime import date

    if earliest and earliest <= start_date:
        return  # 이미 커버됨
    with _backfill_lock:
        tried = _backfilled[kind].get(ticker)
        if tried and tried <= start_date:
            return  # 이 기간까지 이미 백필 시도함(더 과거 데이터 없음)
        _backfilled[kind][ticker] = start_date
    try:
        d0 = date.fromisoformat(start_date)
    except ValueError:
        return
    days_needed = (date.today() - d0).days + 5  # 경계 여유
    try:
        collect(days_needed)
    except Exception as exc:  # noqa: BLE001 - 실패해도 보유분으로 응답
        logger.warning("%s 백필 실패(%s): %s", kind, ticker, exc)


@router.get("/{ticker}/trading-flow")
def get_etf_trading_flow(
    ticker: str,
    start_date: str | None = Query(None),
    end_date: str | None = Query(None),
    days: int = Query(20, ge=1, le=1000),
    auto_collect: bool = Query(True),
):
    # 시세(/prices)와 동일하게 항상 최신순(DESC)으로 반환한다. 기간 조회만 오래된순으로
    # 나가면 최신순을 가정하는 소비자(인사이트의 연속 매수/매도일 계산 등)가 배열 앞쪽,
    # 즉 가장 오래된 구간을 "최근"으로 읽어 반대 결론을 낸다.
    if start_date or end_date:
        if auto_collect and start_date:
            _ensure_coverage("flow", ticker, start_date,
                             repository.trading_flow_earliest_date(ticker),
                             lambda n: collectors.collect_trading_flow(ticker, days=n))
        rows = repository.get_trading_flow_range(ticker, start_date, end_date)  # 오래된→최신
    else:
        rows = repository.get_trading_flow(ticker, days=days)  # 오래된→최신
    return list(reversed(rows))


@router.get("/{ticker}/intraday")
async def get_etf_intraday(
    ticker: str,
    target_date: str | None = Query(None),
    auto_collect: bool = Query(True),
    force_refresh: bool = Query(False),
):
    # 개장 전 분봉은 토스 클라이언트(메인 이벤트 루프의 asyncio 락·스로틀)를 쓰므로 여기서 await하되,
    # 잠깐만 기다린다(토스 지연·장애가 차트 로딩을 붙잡지 않게). DB를 읽는 나머지 응답 구성은 스레드에서 돌린다.
    premarket_rows: list[dict] = []
    today = premarket.today_kst()
    if target_date is None or target_date == today:
        premarket_rows = await premarket.get_premarket_bars_within(ticker)
    if not premarket_rows:
        # 오늘 개장 전 분봉이 없으면 화면에 보일 날짜(직전 거래일 폴백 포함)의 개장 전 분봉을 붙인다.
        shown_day = await asyncio.to_thread(repository.intraday_date, ticker, target_date)
        if shown_day and shown_day < today:
            premarket_rows = await premarket.get_premarket_bars_within(ticker, shown_day)
    return await asyncio.to_thread(
        _intraday_response, ticker, target_date, auto_collect, force_refresh, premarket_rows
    )


def _fetch_live_changes(codes: list[str]) -> dict[str, float]:
    """구성종목의 실시간 등락률을 네이버에서 직접 조회.

    확정 시세(latest_change_pct)는 발굴 카탈로그에만 있는 종목의 경우 며칠씩 정체될 수
    있어 장중 실제 등락과 어긋난다. 실패/결측 종목은 결과에서 빠지고 호출부가 DB 값으로
    폴백한다.
    """
    codes = [c for c in dict.fromkeys(codes) if c]
    if not codes:
        return {}
    workers = max(1, min(config.COLLECT_CONCURRENCY, len(codes)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(naver_client.fetch_stock_basic, codes))
    return {
        code: r["change_pct"]
        for code, r in zip(codes, results)
        if r is not None and r.get("change_pct") is not None
    }


@router.get("/{ticker}/fundamentals")
def get_etf_fundamentals(ticker: str):
    data = repository.get_fundamentals(ticker)
    if data is None:
        raise HTTPException(status_code=404, detail="종목을 찾을 수 없습니다")
    # 구성종목 필드를 프론트 계약(stock_code/stock_name/daily_change_pct)으로 매핑.
    # 전일대비는 모바일 구성종목 응답에 없어, 각 구성종목 코드로 등락률을 조회해 채운다.
    # (해외자산·선물처럼 코드가 없는 구성종목은 조회 불가라 None으로 남는다.)
    holdings = data.get("holdings")
    if holdings:
        codes = [h.get("item_code") for h in holdings]
        db_changes = repository.latest_change_pct(codes)
        live_changes = _fetch_live_changes(codes)
        data["holdings"] = [
            {
                "seq": h.get("seq"),
                "stock_code": h.get("item_code"),
                "stock_name": h.get("item_name"),
                "weight": h.get("weight"),
                "daily_change_pct": live_changes.get(
                    h.get("item_code"), db_changes.get(h.get("item_code"))
                ),
            }
            for h in holdings
        ]
    return data


@router.get("/{ticker}/insights")
def get_etf_insights(ticker: str, period: str = Query("1m")):
    data = insights.build_insights(ticker, period=period)
    if data is None:
        raise HTTPException(status_code=404, detail="종목을 찾을 수 없습니다")
    return data


@router.get("/{ticker}/ai-prompt")
def get_ai_prompt(ticker: str):
    """단일 종목 AI 투자분석 프롬프트 생성(LLM 호출 없이 프롬프트만 반환).

    DB에 저장된 실제 데이터(시세·매매동향·뉴스·펀더멘털)를 RAG context로 결합한다.
    """
    stock = repository.get_stock(ticker)
    if not stock:
        raise HTTPException(status_code=404, detail="종목을 찾을 수 없습니다")
    prompt = ai_prompt.get_prompt(ticker, stock["name"])
    return {"ticker": ticker, "name": stock["name"], "prompt": prompt}

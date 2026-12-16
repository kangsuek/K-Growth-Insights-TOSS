"""토스 실시간 체결(WebSocket) 매니저.

토스 access_token은 서버 자격증명이라 브라우저에 노출할 수 없다. 이 매니저가
프로세스당 단일 커넥션으로 토스 WS(wss://openapi-ws.tossinvest.com/ws/v1)에
접속해 관심종목을 구독하고, 수신한 체결을 프론트엔드가 연결하는 /ws/realtime
클라이언트들에 그대로 중계(broadcast)한다.

구독 선언은 배열이어야 한다: [{"type":"trade:kr","codes":[...]}] — 객체 하나만
보내면 wrong-format 에러가 난다(2026-09-05 실계정 연결로 확인).

/ws/realtime 자체 프로토콜(우리 백엔드↔프론트엔드, 토스 프로토콜과 별개):
- 연결 시 1회: {"type":"snapshot","data":{"quotes":{symbol:quote}}}
- 체결/정합보정마다: {"type":"quote","data":{symbol,open,high,low,last,prev_close,updated_at,
  session,regular_last}}
  (카드/헤더용 집계값 — WS가 시가/고가/저가를 안 주므로 틱 누적 + REST 정합 보정으로 계산)

토스 trade:kr는 KRX 정규장과 NXT 프리(08:00~)·애프터(~20:00) 체결을 합산해 푸시한다.
시가/고가/저가·regular_last는 정규장(09:00:00~15:30:59) 체결로만 만들고, last는 구간과
무관한 마지막 체결가다(session으로 그 체결이 개장 전/정규장/애프터 중 어디인지 알려 준다).
원시 체결 틱은 프론트가 쓰지 않아 중계하지 않는다(예전엔 체결마다 trade 메시지와 종목당
200건 체결 이력을 보내 대역폭·CPU만 썼다).
"""
from __future__ import annotations

import asyncio
import json
import logging
import random
import time
from datetime import datetime, timedelta, timezone

import websockets

from app import config, timeutil
from app.database import get_connection
from app.services import alerts
from app.services.toss_client import TossAuthError, toss_client

logger = logging.getLogger(__name__)

WS_URL = "wss://openapi-ws.tossinvest.com/ws/v1"
PING_INTERVAL_SECONDS = 60
SUBSCRIPTION_REFRESH_SECONDS = 10
RECV_POLL_TIMEOUT_SECONDS = 5
MAX_BACKOFF_SECONDS = 30
QUOTE_RECONCILE_INTERVAL_SECONDS = 30
# 정규장 시가를 찾으려 1분봉을 09:00까지 거슬러 받을 때의 페이지 상한(200봉×3 ≈ 10시간).
MAX_MINUTE_PAGES = 3

# 시장 지수(코스피/코스닥)는 종목과 달리 WS 푸시가 없어 REST 폴링으로 quotes에 합류시킨다.
INDEX_SYMBOLS = ("KOSPI", "KOSDAQ")
MARKET_INDICATOR_POLL_SECONDS = 3

KST = timezone(timedelta(hours=9))


def _load_watchlist_symbols() -> set[str]:
    # 관심종목뿐 아니라 그 ETF들의 구성종목(etf_holdings.item_code)도 함께 구독한다 —
    # 상세페이지 "ETF 주요 구성자산" 표의 전일대비를 실시간으로 보여주기 위함. ETF당
    # 구성종목은 최대 10개(네이버 응답 자체가 Top10만 제공)라 관심종목이 늘어도 토스
    # 연결당 구독 100건 제한을 넘길 걱정은 적다.
    with get_connection() as conn:
        stock_rows = conn.execute("SELECT ticker FROM stocks").fetchall()
        holding_rows = conn.execute(
            "SELECT DISTINCT item_code FROM etf_holdings "
            "WHERE item_code IS NOT NULL AND item_code != ''"
        ).fetchall()
    symbols = {row["ticker"] for row in stock_rows}
    symbols.update(row["item_code"] for row in holding_rows)
    return symbols


def _load_today_base(symbol: str) -> float | None:
    """DB 오늘자 행으로 실시간 등락률의 기준가(KRX 공시 기준가)를 역산한다.

    네이버 change_pct(fluctuationsRatio)는 KRX가 공시하는 기준가로 계산되는데, 이 기준가는
    배당락 등으로 전일 단순 종가와 달라질 수 있다(2026-09-30 000660 실측: prices 테이블의
    전일 raw 종가로 계산하면 -0.3%가 나오지만 실제 기준가 기준으로는 +1.08%가 맞음 — 토스
    캔들의 전일 종가도 raw 값이라 같은 문제를 겪는다). 오늘자 행은 이미 이 올바른
    change_pct로 수집돼 있으므로, close_price / (1 + change_pct/100)로 기준가를 역산한다
    (frontend PriceTable.buildPrevCloseMap과 동일한 방식). 오늘자 행이 아직 없으면 None.
    """
    with get_connection() as conn:
        row = conn.execute(
            "SELECT close_price, change_pct FROM prices WHERE ticker = ? AND date = ?",
            (symbol, _today_kst()),
        ).fetchone()
    if row and row["close_price"] is not None and row["change_pct"] not in (None, -100):
        return row["close_price"] / (1 + row["change_pct"] / 100)
    return None


def _load_db_prev_close(symbol: str) -> float | None:
    """DB에서 오늘 이전 가장 최근 확정 종가(최후 폴백).

    스케줄러가 장중에도 오늘자 행을 계속 upsert하므로(collectors.collect_prices),
    오늘 날짜를 제외하고 그 이전 중 가장 최근 확정 종가를 가져와야 한다. 그냥
    ORDER BY date DESC LIMIT 1만 쓰면 "오늘 장중 현재까지 종가"가 섞여 등락률이
    왜곡된다(2026-09-08 실측: prev_close가 당일 last와 거의 같아지는 현상으로 발견).
    앱이 꺼져 있던 동안 수집이 비면 이 값은 며칠 전 종가일 수 있어(2026-10-02 실측:
    10/1 행이 없어 9/30 종가가 쓰임) 토스 전일봉보다 뒤에 둔다.
    """
    with get_connection() as conn:
        row = conn.execute(
            "SELECT close_price FROM prices WHERE ticker = ? AND date < ? "
            "ORDER BY date DESC LIMIT 1",
            (symbol, _today_kst()),
        ).fetchone()
    return row["close_price"] if row else None


def _load_price_alert_tickers() -> set[str]:
    """활성 목표가 규칙(price_above/price_below)이 있는 종목 집합.

    체결마다 모든 종목의 규칙을 DB에서 조회하면, 규칙이 하나도 없는 ETF 구성종목 체결까지
    스레드를 띄워 SQLite를 열었다. 이 집합에 있는 종목만 판정한다.
    """
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT DISTINCT ticker FROM alert_rules "
            "WHERE status = 'active' AND rule_type IN ('price_above', 'price_below')"
        ).fetchall()
    return {row["ticker"] for row in rows}


def _today_kst() -> str:
    return datetime.now(KST).date().isoformat()


def _now_kst() -> datetime:
    return datetime.now(KST)


def _trade_time(timestamp: str | None) -> datetime:
    """체결 timestamp(ISO8601)를 datetime으로. 없거나 형식이 다르면 수신 시각으로 본다."""
    if timestamp:
        try:
            parsed = datetime.fromisoformat(timestamp)
            if parsed.tzinfo is not None:
                return parsed
        except ValueError:
            pass
    return _now_kst()


def _is_regular_minute(candle: dict, today: str) -> bool:
    """오늘 정규장(09:00~15:30) 구간의 1분봉인지. 분봉 timestamp는 그 분의 시작 시각이다."""
    ts = str(candle.get("timestamp") or "")
    return ts[:10] == today and "09:00" <= ts[11:16] <= "15:30"


def _empty_quote(symbol: str) -> dict:
    return {
        "symbol": symbol,
        # 이 quote가 어느 거래일(KST) 값인지. 날짜가 바뀌면 시가/고가/저가/기준가를 새로 잡는다.
        "trade_date": _today_kst(),
        "open": None,
        "high": None,
        "low": None,
        "last": None,
        "prev_close": None,
        "updated_at": None,
        # last 체결의 구간('pre' | 'regular' | 'after'). 화면이 '개장 전(NXT)'/'애프터(NXT)'를 표시한다.
        "session": None,
        # 마지막 정규장 체결가 — 오늘 봉 종가·주간 수익률은 이 값으로 만든다(NXT 시간외 제외).
        "regular_last": None,
    }


def _empty_seed_state(trade_date: str) -> dict:
    """정합 보정 내부 상태(심볼별, 거래일 단위). quote와 달리 프론트로 내보내지 않는다."""
    return {
        "trade_date": trade_date,
        "daily_fetched": False,        # 1일봉(전일 종가) 조회는 하루 1회면 충분하다
        "candle_prev_close": None,
        "minute_synced_until": None,   # 병합을 마친 가장 최근 정규장 분봉 timestamp
        "regular_final": False,        # 15:31 이후 최종 정합을 마쳤으면 그날은 더 받지 않는다
    }


class TossRealtimeManager:
    def __init__(self) -> None:
        self._task: asyncio.Task | None = None
        self._quote_task: asyncio.Task | None = None
        self._market_indicator_task: asyncio.Task | None = None
        self._seed_tasks: set[asyncio.Task] = set()
        self._clients: set = set()
        self._current_symbols: set[str] = set()
        self._stopping = False
        self.quotes: dict[str, dict] = {}
        self._seed_state: dict[str, dict] = {}
        # 목표가 규칙이 있는 종목과, 지금 판정 중인 종목(종목당 동시 판정 1건으로 제한).
        self._price_alert_tickers: set[str] = set()
        self._alert_checks_inflight: set[str] = set()
        # 화면 상태 배지용 연결 상태(get_status 참고).
        self.status = "disconnected"
        self.last_trade_at: str | None = None
        self.last_error: str | None = None
        # 정합 보정 루프를 30초 대기 없이 즉시 한 바퀴 돌리게 하는 신호(기동 보충 수집 완료 시).
        self._reconcile_event: asyncio.Event | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def start(self) -> None:
        if self._task is not None and not self._task.done():
            logger.warning("실시간 시세 매니저가 이미 실행 중입니다 — 중복 시작을 무시합니다.")
            return
        # 키가 없어 시작하지 않더라도 루프는 기억해 둔다 — 나중에 설정 화면에서 키를 넣으면
        # 다른 스레드(API 요청)에서 request_restart로 이 루프에 재시작을 걸 수 있어야 한다.
        self._loop = asyncio.get_running_loop()
        if not (config.TOSS_CLIENT_ID and config.TOSS_CLIENT_SECRET):
            logger.info("토스 자격증명이 없어 실시간 시세 매니저를 시작하지 않습니다.")
            self.status = "no_credentials"
            return
        self._stopping = False
        self.status = "connecting"
        self._reconcile_event = asyncio.Event()
        self._task = asyncio.create_task(self._run())
        self._quote_task = asyncio.create_task(self._quote_reconciliation_loop())
        self._market_indicator_task = asyncio.create_task(self._market_indicator_loop())

    async def stop(self) -> None:
        self._stopping = True
        self.status = "disconnected"
        for attr in ("_task", "_quote_task", "_market_indicator_task"):
            task = getattr(self, attr)
            if task is not None:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
                setattr(self, attr, None)

        pending = list(self._seed_tasks)
        for task in pending:
            task.cancel()
        for task in pending:
            try:
                await task
            except asyncio.CancelledError:
                pass
        self._seed_tasks.clear()

    async def restart(self) -> None:
        """토스 키가 바뀌었을 때 연결을 처음부터 다시 맺는다(토큰 캐시도 버림)."""
        await self.stop()
        toss_client.reset_token()
        self.last_error = None
        self.start()

    def request_restart(self) -> None:
        """다른 스레드(설정 저장 API)에서 이벤트 루프에 재시작을 요청한다. 루프가 없으면 무시."""
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        asyncio.run_coroutine_threadsafe(self.restart(), loop)

    def get_status(self) -> dict:
        """화면 상태 배지용 실시간 연결 상태.

        status: connected | connecting | disconnected | no_credentials | auth_failed
        """
        return {
            "status": self.status,
            "last_trade_at": self.last_trade_at,
            "last_error": self.last_error,
            "subscribed": len(self._current_symbols),
        }

    def refresh_price_alert_tickers(self) -> None:
        """목표가 규칙이 있는 종목 집합을 DB에서 다시 읽는다(규칙 생성·수정·삭제 직후 호출)."""
        try:
            self._price_alert_tickers = _load_price_alert_tickers()
        except Exception:
            logger.warning("목표가 규칙 종목 목록 갱신 실패", exc_info=True)

    def request_reconcile(self) -> None:
        """정합 보정(기준가·시가/고가/저가 재계산)을 즉시 한 바퀴 돌리게 한다.

        기동 보충 수집처럼 DB 시세가 새로 채워진 직후 다른 스레드에서 호출한다 — 30초를
        기다리지 않고 새 기준가가 화면 등락률에 반영되도록. 매니저가 꺼져 있으면 무시한다.
        """
        loop, event = self._loop, self._reconcile_event
        if loop is None or event is None or loop.is_closed():
            return
        loop.call_soon_threadsafe(event.set)

    def _quote_for_today(self, symbol: str) -> dict:
        """오늘(KST) 거래일의 quote를 돌려준다. 다른 날짜 값이면 새로 시작한다.

        이 앱은 켜 둔 채로 날을 넘길 수 있어(데스크톱 앱), 어제 quote를 그대로 이어 쓰면
        다음 날 시가가 어제 값으로 남고 고가/저가에 어제 범위가 섞이며 기준가도 그저께
        종가로 고정된다. 날짜가 바뀌면 quote와 체결 이력을 비우고 새 거래일로 시작한다.
        """
        quote = self.quotes.get(symbol)
        if quote is None or quote.get("trade_date") != _today_kst():
            quote = _empty_quote(symbol)
            self.quotes[symbol] = quote
        return quote

    def _seed_state_for_today(self, symbol: str) -> dict:
        state = self._seed_state.get(symbol)
        if state is None or state["trade_date"] != _today_kst():
            state = _empty_seed_state(_today_kst())
            self._seed_state[symbol] = state
        return state

    def _spawn_seed_task(self, symbol: str) -> None:
        """새로 추가된 심볼의 quote를 백그라운드로 시딩한다.

        참조를 self._seed_tasks에 보관해 GC 대상이 되지 않게 하고, 완료 시
        자동으로 정리하며, stop()에서 취소·대기할 수 있게 한다.
        """
        task = asyncio.create_task(self._seed_quote_safe(symbol))
        self._seed_tasks.add(task)
        task.add_done_callback(self._seed_tasks.discard)

    async def _check_price_alerts_safe(self, symbol: str, price: float) -> None:
        """체결가로 목표가 알림을 판정한다. 동기 SQLite 접근(alerts.py)이라
        스레드로 오프로드해 이벤트 루프를 막지 않는다."""
        try:
            await asyncio.to_thread(alerts.check_price_rules_for_ticker, symbol, price)
        except Exception:
            logger.warning("종목 %s 실시간 목표가 알림 판정 실패", symbol, exc_info=True)
        finally:
            self._alert_checks_inflight.discard(symbol)

    def _spawn_alert_check(self, symbol: str, price: float) -> None:
        """체결마다 목표가 알림을 fire-and-forget으로 판정한다.

        네이버 분봉 기반 1분 주기 판정(alerts.check_price_rules_after_intraday_collect)은
        토스 WS 장애 시 폴백으로 그대로 유지한 채, 이 경로가 체결 발생 후 수 초 이내로
        더 빠르게 반응한다. trigger_price_rule의 원자적 조건부 갱신이 이미 두 경로의 중복
        트리거를 막아준다.

        목표가 규칙이 있는 종목만, 그리고 종목당 동시에 한 건만 판정한다. 판정 중에 들어온
        체결은 건너뛰지만 다음 체결에서 다시 판정하므로 도달 감지가 늦어지는 건 수 초 이내다.
        """
        if symbol not in self._price_alert_tickers or symbol in self._alert_checks_inflight:
            return
        self._alert_checks_inflight.add(symbol)
        task = asyncio.create_task(self._check_price_alerts_safe(symbol, price))
        self._seed_tasks.add(task)
        task.add_done_callback(self._seed_tasks.discard)

    def register(self, websocket) -> None:
        self._clients.add(websocket)

    def unregister(self, websocket) -> None:
        self._clients.discard(websocket)

    async def broadcast(self, payload: dict) -> None:
        message = json.dumps(payload)
        dead = []
        for client in list(self._clients):
            try:
                await client.send_text(message)
            except Exception:
                dead.append(client)
        for client in dead:
            self._clients.discard(client)

    def snapshot(self) -> dict:
        return {"quotes": dict(self.quotes)}

    async def seed_quote(self, symbol: str) -> None:
        """기준가(prev_close)와 정규장 시가/고가/저가를 REST로 채우거나 정합 보정한다.

        기준가는 30초마다 매번 다시 계산한다(한 번 정하면 끝까지 남던 예전 방식은, 앱 기동
        시점에 DB가 비어 있거나 며칠 지난 상태면 틀린 기준가가 하루 종일 남았다). 우선순위:
          1. DB 오늘자 행으로 역산한 KRX 기준가 — 배당락까지 정확(_load_today_base)
          2. 토스 1일봉의 전일 확정 종가 — DB가 아직 보충 수집 전이어도 직전 거래일을 정확히 짚음
             (ETF 구성종목처럼 DB 이력이 아예 없는 심볼도 이 값을 쓴다)
          3. DB 오늘 이전 최신 종가 — 최후 폴백(_load_db_prev_close)

        토스 1일봉의 '오늘 봉'은 NXT 프리마켓 체결부터 생겨 시가/고가/저가에 시간외 가격이
        섞일 수 있으므로 쓰지 않는다. 전일 종가만 하루 1회 받아 두고, 정규장 시가/고가/저가는
        1분봉의 09:00~15:30 구간으로 보정한다(_reconcile_regular_minutes).
        """
        self._quote_for_today(symbol)
        state = self._seed_state_for_today(symbol)

        today_base = await asyncio.to_thread(_load_today_base, symbol)

        if not state["daily_fetched"]:
            payload = await toss_client.get(
                "/api/v1/candles", params={"symbol": symbol, "interval": "1d", "count": 2}
            )
            candles = payload["result"]["candles"]
            # 다른 await 사이에 날짜가 바뀌었을 수 있어 다시 확인한다.
            state = self._seed_state_for_today(symbol)
            candle_prev_close = None
            if candles:
                if candles[0]["timestamp"][:10] == _today_kst():
                    if len(candles) >= 2:
                        candle_prev_close = float(candles[1]["closePrice"])
                else:
                    # 오늘자 봉이 아직 없으면(장 시작 전 등) 최신 봉 자체가 가장 최근 확정 종가다.
                    candle_prev_close = float(candles[0]["closePrice"])
            state["candle_prev_close"] = candle_prev_close
            state["daily_fetched"] = True

        quote = self._quote_for_today(symbol)
        prev_close = today_base if today_base is not None else state["candle_prev_close"]
        if prev_close is None:
            prev_close = await asyncio.to_thread(_load_db_prev_close, symbol)
            quote = self._quote_for_today(symbol)
        if prev_close is not None:
            quote["prev_close"] = prev_close

        now = _now_kst()
        if now.time() >= timeutil.MARKET_OPEN and not state["regular_final"]:
            await self._reconcile_regular_minutes(symbol, now)

    async def _reconcile_regular_minutes(self, symbol: str, now: datetime) -> None:
        """토스 1분봉의 정규장 구간(09:00~15:30)으로 시가/고가/저가·regular_last를 보정한다.

        - 그날 처음이면(앱을 장중에 켠 경우 포함) 09:00에 닿을 때까지 거슬러 받아 정규장 시가를 고정한다.
        - 이후엔 마지막으로 병합한 분부터 지금까지만 한 페이지로 받는다(심볼당 1회/바퀴).
        - 고가/저가는 넓히는 방향으로만 병합한다(REST가 틱보다 늦을 수 있어 후퇴시키지 않음).
        - 15:31 이후 한 번 최종 정합을 마치면 그날은 더 요청하지 않는다(애프터는 정규장과 무관).
        """
        today = _today_kst()
        state = self._seed_state_for_today(symbol)
        now_kst = now.astimezone(KST).replace(microsecond=0)
        end = min(now_kst, datetime.combine(now_kst.date(), timeutil.REGULAR_SESSION_END, tzinfo=KST))
        first_sync = state["minute_synced_until"] is None
        if first_sync:
            count = 200
        else:
            synced = datetime.fromisoformat(state["minute_synced_until"])
            count = min(200, max(2, int((end - synced).total_seconds() // 60) + 2))

        regular: dict[str, dict] = {}
        before = end.isoformat()
        for _ in range(MAX_MINUTE_PAGES if first_sync else 1):
            payload = await toss_client.get(
                "/api/v1/candles",
                params={"symbol": symbol, "interval": "1m", "count": count, "before": before},
            )
            result = payload.get("result") or {}
            candles = result.get("candles") or []
            for candle in candles:
                if _is_regular_minute(candle, today):
                    regular[candle["timestamp"]] = candle   # 페이지 경계(nextBefore 포함) 중복 제거
            oldest = str(candles[-1].get("timestamp") or "") if candles else ""
            next_before = result.get("nextBefore")
            if not candles or not next_before or oldest[:10] < today or oldest[11:16] <= "09:00":
                break
            before = next_before

        if _today_kst() != today:
            return  # 응답을 기다리는 사이 날짜가 바뀌었다
        quote = self._quote_for_today(symbol)
        state = self._seed_state_for_today(symbol)
        if regular:
            ordered = [regular[ts] for ts in sorted(regular)]
            rest_high = max(float(c["highPrice"]) for c in ordered)
            rest_low = min(float(c["lowPrice"]) for c in ordered)
            quote["high"] = rest_high if quote["high"] is None else max(quote["high"], rest_high)
            quote["low"] = rest_low if quote["low"] is None else min(quote["low"], rest_low)
            if first_sync and ordered[0]["timestamp"][11:16] >= "09:00":
                # 거슬러 받은 범위의 첫 정규장 분봉 시가 = 오늘 정규장 시가(틱 유실 대비 고정).
                quote["open"] = float(ordered[0]["openPrice"])
            elif quote["open"] is None:
                quote["open"] = float(ordered[0]["openPrice"])
            newest = ordered[-1]
            if quote["regular_last"] is None or now_kst.time() > timeutil.REGULAR_SESSION_END:
                # 장중엔 틱이 더 최신이라 비어 있을 때만 채우고, 정규장이 끝난 뒤 최종 정합에서는
                # 15:30 종가 단일가 틱이 유실됐을 수 있어 마지막 정규장 분봉 종가로 확정한다.
                quote["regular_last"] = float(newest["closePrice"])
            if quote["last"] is None:
                quote["last"] = float(newest["closePrice"])
                quote["updated_at"] = newest["timestamp"]
                quote["session"] = "regular"
            synced_until = state["minute_synced_until"]
            if synced_until is None or newest["timestamp"] > synced_until:
                state["minute_synced_until"] = newest["timestamp"]
        # 정규장 분봉이 아직 없으면(09:00 직후 등) minute_synced_until이 비어 있어 다음 바퀴에 다시
        # 처음부터 받는다.
        if now_kst.time() > timeutil.REGULAR_SESSION_END:
            state["regular_final"] = True

    async def _seed_quote_safe(self, symbol: str) -> None:
        before = dict(self.quotes.get(symbol, {}))
        try:
            await self.seed_quote(symbol)
        except Exception:
            logger.warning("종목 %s 실시간 시세 시딩 실패", symbol, exc_info=True)
            return
        after = self.quotes.get(symbol)
        if after and after != before:
            await self.broadcast({"type": "quote", "data": dict(after)})

    async def _quote_reconciliation_loop(self) -> None:
        while not self._stopping:
            # 이번 바퀴 도중에 들어온 재계산 요청도 다음 바퀴로 이어지게, 시작 전에만 비운다.
            if self._reconcile_event is not None:
                self._reconcile_event.clear()
            for symbol in list(self._current_symbols):
                if self._stopping:
                    break
                await self._seed_quote_safe(symbol)
            if self._reconcile_event is None:
                await asyncio.sleep(QUOTE_RECONCILE_INTERVAL_SECONDS)
                continue
            try:
                await asyncio.wait_for(
                    self._reconcile_event.wait(), timeout=QUOTE_RECONCILE_INTERVAL_SECONDS
                )
            except asyncio.TimeoutError:
                pass

    async def _load_index_prev_close(self, symbol: str) -> float | None:
        """지수의 전일 확정 종가를 캔들 2개(count=2)로 구한다.

        seed_quote()와 동일한 패턴: 최신 봉이 오늘자면 두 번째 봉이 전일 종가, 오늘자가
        아니면(장 시작 전 등) 그 봉 자체가 전일 종가다.
        """
        payload = await toss_client.get(
            f"/api/v1/market-indicators/{symbol}/candles", params={"interval": "1d", "count": 2}
        )
        candles = payload["result"]["candles"]
        if not candles:
            return None
        if candles[0]["timestamp"][:10] != _today_kst():
            return float(candles[0]["closePrice"])
        if len(candles) >= 2:
            return float(candles[1]["closePrice"])
        return None

    async def _market_indicator_loop(self) -> None:
        """시장 지수(코스피/코스닥)는 WS 푸시가 없어 REST를 3초마다 폴링해 quotes에 합류시킨다.

        "KOSPI"/"KOSDAQ" 키는 6자리 종목코드와 절대 겹치지 않으므로 기존 quotes 딕셔너리에
        안전하게 함께 둘 수 있다 — 그러면 기존 broadcast()/REST/WS 경로를 전혀 안 고쳐도
        프론트가 1초 주기로 반영하는 quotes에 지수도 자연히 나타난다.
        """
        while not self._stopping:
            try:
                payload = await toss_client.get(
                    "/api/v1/market-indicators/prices",
                    params={"symbols": ",".join(INDEX_SYMBOLS)},
                )
                rows = payload.get("result", [])
            except Exception:
                logger.warning("시장 지수 시세 조회 실패", exc_info=True)
                rows = []

            for row in rows:
                symbol = row.get("symbol")
                if symbol not in INDEX_SYMBOLS or row.get("lastPrice") is None:
                    continue
                # 한 심볼(주로 prev_close 조회) 실패가 나머지 심볼 처리를 막지 않도록
                # 심볼별로 개별 try/except로 감싼다 — 안 그러면 KOSPI가 실패할 때마다
                # 같은 사이클의 KOSDAQ도 매번 함께 건너뛰어진다(순서상 KOSPI가 먼저 옴).
                try:
                    # 날짜가 바뀌면 새 quote로 시작해 전일 종가(prev_close)를 다시 조회한다.
                    quote = self._quote_for_today(symbol)
                    quote["last"] = float(row["lastPrice"])
                    quote["updated_at"] = row.get("timestamp")
                    if quote["prev_close"] is None:
                        quote["prev_close"] = await self._load_index_prev_close(symbol)
                    await self.broadcast({"type": "quote", "data": dict(quote)})
                except Exception:
                    logger.warning("시장 지수 %s 시세 갱신 실패", symbol, exc_info=True)

            await asyncio.sleep(MARKET_INDICATOR_POLL_SECONDS)

    async def _declare_subscriptions(self, ws, symbols: set[str]) -> None:
        added = symbols - self._current_symbols
        payload = [{"type": "trade:kr", "codes": sorted(symbols)}] if symbols else []
        await ws.send(json.dumps(payload))
        self._current_symbols = set(symbols)
        for symbol in added:
            self._spawn_seed_task(symbol)

    async def handle_message(self, ws, raw: str) -> None:
        """수신 프레임 1건을 파싱해 분기 처리한다(재연결/재선언 등 부수효과 포함)."""
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            logger.warning("실시간 시세 프레임 파싱 실패: %s", raw[:200])
            return

        msg_type = data.get("type")

        if msg_type == "message":
            topic = data.get("topic") or ""
            symbol = topic.split(":")[-1] if topic else None
            trade = data.get("data") or {}
            if not symbol or "price" not in trade:
                return
            price = float(trade["price"])
            timestamp = trade.get("timestamp")
            session = timeutil.trade_session(_trade_time(timestamp))
            # 날짜가 바뀌었으면 quote를 새로 시작한 뒤 방금 받은 체결을 반영한다.
            quote = self._quote_for_today(symbol)

            # 시가/고가/저가는 정규장 체결로만 — NXT 프리·애프터 체결은 현재가에만 반영한다.
            if session == "regular":
                quote["open"] = price if quote["open"] is None else quote["open"]
                quote["high"] = price if quote["high"] is None else max(quote["high"], price)
                quote["low"] = price if quote["low"] is None else min(quote["low"], price)
                quote["regular_last"] = price
            quote["last"] = price
            quote["updated_at"] = timestamp
            quote["session"] = session
            self.last_trade_at = timestamp
            await self.broadcast({"type": "quote", "data": dict(quote)})
            self._spawn_alert_check(symbol, price)

        elif msg_type == "error":
            error = data.get("error") or {}
            code = error.get("code")
            if code == "server-shutdown":
                logger.info("토스 서버 재시작 통보 수신 — 재연결합니다.")
                await ws.close()
            elif code == "rate-limit-exceeded":
                await asyncio.sleep(1)
                await self._declare_subscriptions(ws, self._current_symbols)
            else:
                logger.warning("토스 실시간 에러 프레임: %s", error)

        elif msg_type == "subscriptions":
            logger.info(
                "실시간 구독 확정: %s, 거부: %s", data.get("subscribed"), data.get("rejected")
            )
        # type == "pong"은 keepalive 확인용이라 별도 처리 불필요.

    async def _run(self) -> None:
        attempt = 0
        while not self._stopping:
            try:
                # 인증 실패는 키를 고칠 때까지 그대로 보여준다(재시도마다 'connecting'으로 바꾸면
                # 배지가 '토스 인증 실패'와 '실시간 끊김' 사이를 오간다).
                if self.status != "auth_failed":
                    self.status = "connecting"
                token = await toss_client.get_access_token()
                async with websockets.connect(
                    WS_URL, additional_headers={"Authorization": f"Bearer {token}"}
                ) as ws:
                    attempt = 0
                    self.status = "connected"
                    self.last_error = None
                    symbols = await asyncio.to_thread(_load_watchlist_symbols)
                    await self._declare_subscriptions(ws, symbols)
                    await asyncio.to_thread(self.refresh_price_alert_tickers)

                    last_ping = time.monotonic()
                    last_refresh = time.monotonic()
                    while not self._stopping:
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=RECV_POLL_TIMEOUT_SECONDS)
                            await self.handle_message(ws, raw)
                        except asyncio.TimeoutError:
                            pass

                        now = time.monotonic()
                        if now - last_ping >= PING_INTERVAL_SECONDS:
                            await ws.send("PING")
                            last_ping = now
                        if now - last_refresh >= SUBSCRIPTION_REFRESH_SECONDS:
                            new_symbols = await asyncio.to_thread(_load_watchlist_symbols)
                            if new_symbols != self._current_symbols:
                                await self._declare_subscriptions(ws, new_symbols)
                            await asyncio.to_thread(self.refresh_price_alert_tickers)
                            last_refresh = now
            except asyncio.CancelledError:
                raise
            except TossAuthError as exc:
                # 자격증명 오류는 재시도해도 풀리지 않지만, 키를 고치면 바로 붙도록 백오프로 계속 시도한다.
                self.status = "auth_failed"
                self.last_error = str(exc)
                logger.warning("토스 인증 실패 — 토스 키를 확인하세요: %s", exc)
            except Exception as exc:
                self.status = "disconnected"
                self.last_error = str(exc)
                logger.warning("토스 실시간 연결이 끊겼습니다. 재연결을 시도합니다: %s", exc)

            if self._stopping:
                break
            attempt += 1
            backoff = min(MAX_BACKOFF_SECONDS, 2 ** (attempt - 1)) + random.uniform(0, 1)
            await asyncio.sleep(backoff)


realtime_manager = TossRealtimeManager()

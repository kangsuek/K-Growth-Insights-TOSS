"""NXT 개장 전(프리마켓) 1분봉 — 종목 상세 "오늘의 가격 흐름" 차트 전용.

네이버 분봉은 09:00(정규장)부터만 내려주므로, 개장 전 구간(NXT 프리마켓 08:00~08:50)은 토스 1분봉에서
받아 상세 분봉 응답에만 합친다. intraday_prices(DB)에는 저장하지 않는다 — 히트맵 스파크라인·목표가
알림·종목 발굴 지표가 정규장 분봉을 전제로 하므로 그 소비처까지 바뀌지 않게 하기 위함이다.

- NXT에서 거래되지 않는 종목(대부분의 ETF)은 개장 전 분봉이 없어 빈 목록이 된다.
- 토스 REST는 계정당 초당 1회라 메모리 캐시를 둔다: 개장 전(08:00~08:59)에는 REFRESH_SECONDS마다
  다시 받고, 09:00 이후 한 번 받으면 그날 값은 바뀌지 않으므로 확정한다. 빈 결과도 캐시한다.
- 토스 키 미설정·인증 실패·HTTP 오류는 빈 목록을 돌려준다(차트는 정규장 분봉만으로 그대로 동작).
"""
from __future__ import annotations

import asyncio
import logging
import time as time_mod
from datetime import datetime, time

import httpx

from app import config, timeutil
from app.services.naver_client import is_valid_ticker
from app.services.toss_client import TossAuthError, toss_client

logger = logging.getLogger(__name__)

PREMARKET_START = "08:00"
PREMARKET_END = "08:50"        # NXT 프리마켓 종료(미포함). 08:50~08:59 토스 봉은 거래량 0인 채움 봉이다.
REFRESH_SECONDS = 30
MINUTE_COUNT = 60

# ticker → {"date", "fetched_at"(monotonic), "bars", "final"}
_cache: dict[str, dict] = {}
_locks: dict[str, asyncio.Lock] = {}


def _now_kst() -> datetime:
    return datetime.now(timeutil.KST)


def today_kst() -> str:
    return _now_kst().date().isoformat()


def _to_row(candle: dict) -> dict:
    """토스 1분봉 → 네이버 분봉 행과 같은 모양(datetime은 오프셋 없는 'YYYY-MM-DDTHH:MM:SS')."""
    return {
        "datetime": str(candle["timestamp"])[:19],
        "open_price": float(candle["openPrice"]),
        "high_price": float(candle["highPrice"]),
        "low_price": float(candle["lowPrice"]),
        "price": float(candle["closePrice"]),
        "volume": int(float(candle.get("volume") or 0)),
    }


def _filter_premarket(candles: list[dict], today: str) -> list[dict]:
    rows: dict[str, dict] = {}
    for candle in candles:
        ts = str(candle.get("timestamp") or "")
        if ts[:10] == today and PREMARKET_START <= ts[11:16] < PREMARKET_END:
            rows[ts[:19]] = _to_row(candle)
    return [rows[k] for k in sorted(rows)]


async def _fetch(ticker: str, now: datetime) -> list[dict]:
    open_at = datetime.combine(now.date(), timeutil.MARKET_OPEN, tzinfo=timeutil.KST)
    before = min(now.replace(microsecond=0), open_at)
    payload = await toss_client.get(
        "/api/v1/candles",
        params={"symbol": ticker, "interval": "1m", "count": MINUTE_COUNT, "before": before.isoformat()},
    )
    candles = (payload.get("result") or {}).get("candles") or []
    return _filter_premarket(candles, now.date().isoformat())


async def get_premarket_bars(ticker: str) -> list[dict]:
    """오늘 개장 전(08:00~08:49) 1분봉을 시간순으로 반환한다. 해당 없으면 빈 목록."""
    now = _now_kst()
    if now.weekday() >= 5 or now.time() < time(8, 0):
        return []
    if not (config.TOSS_CLIENT_ID and config.TOSS_CLIENT_SECRET) or not is_valid_ticker(ticker):
        return []
    today = now.date().isoformat()

    lock = _locks.setdefault(ticker, asyncio.Lock())
    async with lock:   # 같은 종목 동시 요청이 토스를 중복 호출하지 않게
        cached = _cache.get(ticker)
        if cached and cached["date"] == today and (
            cached["final"] or time_mod.monotonic() - cached["fetched_at"] < REFRESH_SECONDS
        ):
            return list(cached["bars"])
        try:
            bars = await _fetch(ticker, now)
        except (TossAuthError, httpx.HTTPError, KeyError, ValueError, TypeError) as exc:
            logger.warning("개장 전 분봉 조회 실패(%s): %s", ticker, exc)
            # 실패도 잠깐 캐시해 화면 자동 갱신마다 토스를 두드리지 않는다(확정은 하지 않음).
            bars = list(cached["bars"]) if cached and cached["date"] == today else []
            _cache[ticker] = {"date": today, "fetched_at": time_mod.monotonic(), "bars": bars, "final": False}
            return list(bars)
        _cache[ticker] = {
            "date": today,
            "fetched_at": time_mod.monotonic(),
            "bars": bars,
            "final": now.time() >= timeutil.MARKET_OPEN,
        }
        return list(bars)

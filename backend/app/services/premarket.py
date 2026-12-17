"""NXT 개장 전(프리마켓) 1분봉 — 종목 상세 "오늘의 가격 흐름"과 대시보드 히트맵 미니그래프용.

네이버 분봉은 09:00(정규장)부터만 내려주므로, 개장 전 구간(NXT 프리마켓 08:00~08:50)은 토스 1분봉에서
받아 상세·배치 분봉 응답에만 합친다. intraday_prices(DB)에는 저장하지 않는다 — 목표가 알림·종목 발굴 지표가
정규장 분봉을 전제로 하므로 그 소비처까지 바뀌지 않게 하기 위함이다.

- NXT에서 거래되지 않는 종목(대부분의 ETF)은 개장 전 분봉이 없어 빈 목록이 된다.
- 토스 REST는 계정당 초당 1회라 메모리 캐시를 둔다: 개장 전(08:00~08:59)에는 REFRESH_SECONDS마다
  다시 받고, 09:00 이후 한 번 받으면 그날 값은 바뀌지 않으므로 확정한다. 빈 결과도 캐시한다.
- NXT 미거래 종목은 첫 조회에서 판별해 그날은 빈 결과로 확정한다(오늘 개장 전 봉이 없고 최신 봉이 직전 거래일 15:30
  이전 = 애프터 체결 없음). 그래서 개장 전 30초 갱신은 NXT 종목만 돈다.
- 토스 키 미설정·인증 실패·HTTP 오류는 빈 목록을 돌려준다(차트는 정규장 분봉만으로 그대로 동작).
- 상세 화면은 get_premarket_bars_within으로 잠깐(DETAIL_WAIT_SECONDS)만 기다리고, 그 안에 못 받으면 캐시 값을 쓰고
  조회는 백그라운드에서 마저 끝낸다(토스 지연·장애가 차트 로딩을 붙잡지 않게). 대시보드 히트맵(여러 종목)은
  peek_premarket_bars로 캐시만 즉시 읽은 뒤 warm_premarket으로 백그라운드에서 순차로 채운다.
- is_known_non_nxt: 그날 조회로 NXT 미거래로 판별된 종목인지 — 장 마감 후 애프터 분봉 보충 수집에서 뺀다.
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
DETAIL_WAIT_SECONDS = 2.0
MINUTE_COUNT = 60

REGULAR_CLOSE = "15:30"

# ticker → {"date", "fetched_at"(monotonic), "bars", "final", "non_nxt"}
_cache: dict[str, dict] = {}
_locks: dict[str, asyncio.Lock] = {}
_warm_task: asyncio.Task | None = None
_pending: set[asyncio.Task] = set()   # 기다리다 만 상세 조회 태스크(GC로 사라지지 않게 참조 유지)


def _now_kst() -> datetime:
    return datetime.now(timeutil.KST)


def _mono() -> float:
    """캐시 신선도용 단조 시계(테스트에서 이 함수만 바꿔 끼운다 — time.monotonic 자체를 바꾸면 이벤트 루프 시계도 멈춘다)."""
    return time_mod.monotonic()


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


def _looks_non_nxt(candles: list[dict], today: str) -> bool:
    """오늘 이전 봉만 있고 그 최신 봉이 정규장 마감(15:30) 이전이면 애프터 체결이 없는 NXT 미거래 종목으로 본다.

    NXT 종목은 토스가 애프터 구간(~20:00)까지 1분봉을 채워 주므로 직전 거래일 최신 봉이 15:30을 넘는다.
    """
    stamps = [str(c.get("timestamp") or "") for c in candles]
    if not stamps:
        return False
    newest = max(stamps)
    return newest[:10] < today and newest[11:16] <= REGULAR_CLOSE


async def _fetch(ticker: str, now: datetime) -> tuple[list[dict], bool]:
    """(오늘 개장 전 분봉, NXT 미거래로 보이는지)."""
    open_at = datetime.combine(now.date(), timeutil.MARKET_OPEN, tzinfo=timeutil.KST)
    before = min(now.replace(microsecond=0), open_at)
    payload = await toss_client.get(
        "/api/v1/candles",
        params={"symbol": ticker, "interval": "1m", "count": MINUTE_COUNT, "before": before.isoformat()},
    )
    candles = (payload.get("result") or {}).get("candles") or []
    today = now.date().isoformat()
    bars = _filter_premarket(candles, today)
    return bars, (not bars and _looks_non_nxt(candles, today))


def _applicable(ticker: str, now: datetime) -> bool:
    """개장 전 분봉을 조회할 대상인지(평일 08:00 이후 + 토스 키 + 올바른 티커)."""
    if now.weekday() >= 5 or now.time() < time(8, 0):
        return False
    return bool(config.TOSS_CLIENT_ID and config.TOSS_CLIENT_SECRET) and is_valid_ticker(ticker)


def _is_fresh(cached: dict | None, today: str) -> bool:
    return bool(cached) and cached["date"] == today and (
        cached["final"] or _mono() - cached["fetched_at"] < REFRESH_SECONDS
    )


async def get_premarket_bars(ticker: str) -> list[dict]:
    """오늘 개장 전(08:00~08:49) 1분봉을 시간순으로 반환한다. 해당 없으면 빈 목록."""
    now = _now_kst()
    if not _applicable(ticker, now):
        return []
    today = now.date().isoformat()

    lock = _locks.setdefault(ticker, asyncio.Lock())
    async with lock:   # 같은 종목 동시 요청이 토스를 중복 호출하지 않게
        cached = _cache.get(ticker)
        if _is_fresh(cached, today):
            return list(cached["bars"])
        try:
            bars, non_nxt = await _fetch(ticker, now)
        except (TossAuthError, httpx.HTTPError, KeyError, ValueError, TypeError) as exc:
            logger.warning("개장 전 분봉 조회 실패(%s): %s", ticker, exc)
            # 실패도 잠깐 캐시해 화면 자동 갱신마다 토스를 두드리지 않는다(확정은 하지 않음).
            bars = list(cached["bars"]) if cached and cached["date"] == today else []
            _cache[ticker] = {
                "date": today, "fetched_at": _mono(), "bars": bars, "final": False, "non_nxt": False,
            }
            return list(bars)
        _cache[ticker] = {
            "date": today,
            "fetched_at": _mono(),
            "bars": bars,
            "final": non_nxt or now.time() >= timeutil.MARKET_OPEN,
            "non_nxt": non_nxt,
        }
        return list(bars)


async def get_premarket_bars_within(ticker: str, timeout: float = DETAIL_WAIT_SECONDS) -> list[dict]:
    """get_premarket_bars를 timeout까지만 기다린다. 넘으면 캐시 값을 돌려주고 조회는 백그라운드에서 마저 끝낸다."""
    task = asyncio.ensure_future(get_premarket_bars(ticker))
    try:
        return await asyncio.wait_for(asyncio.shield(task), timeout)
    except asyncio.TimeoutError:
        _pending.add(task)
        task.add_done_callback(_pending.discard)
        return peek_premarket_bars(ticker)


def is_known_non_nxt(ticker: str) -> bool:
    """오늘 조회로 NXT 미거래(애프터 체결 없음)로 판별된 종목인지. 조회 전이면 False."""
    cached = _cache.get(ticker)
    return bool(cached and cached["date"] == today_kst() and cached.get("non_nxt"))


def peek_premarket_bars(ticker: str) -> list[dict]:
    """캐시에 있는 오늘 개장 전 분봉만 즉시 반환한다(토스 호출 없음, 히트맵 배치용)."""
    now = _now_kst()
    if not _applicable(ticker, now):
        return []
    cached = _cache.get(ticker)
    if not cached or cached["date"] != now.date().isoformat():
        return []
    return list(cached["bars"])


def warm_premarket(tickers: list[str]) -> None:
    """캐시가 없거나 갱신할 때가 된 종목의 개장 전 분봉을 백그라운드에서 순차로 받아 둔다.

    이벤트 루프 안에서 호출해야 한다. 이미 데우는 중이면 새로 띄우지 않는다(다음 호출 때 남은 종목을 이어 받음).
    """
    global _warm_task
    now = _now_kst()
    today = now.date().isoformat()
    targets = [t for t in dict.fromkeys(tickers) if _applicable(t, now) and not _is_fresh(_cache.get(t), today)]
    if not targets or (_warm_task is not None and not _warm_task.done()):
        return

    async def _run() -> None:
        for ticker in targets:
            try:
                await get_premarket_bars(ticker)
            except Exception as exc:  # noqa: BLE001 - 한 종목 실패로 나머지를 멈추지 않는다
                logger.warning("개장 전 분봉 백그라운드 조회 실패(%s): %s", ticker, exc)

    _warm_task = asyncio.get_running_loop().create_task(_run())

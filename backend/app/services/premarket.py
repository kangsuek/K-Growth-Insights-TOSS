"""NXT 개장 전(프리마켓) 1분봉 — 종목 상세 "오늘의 가격 흐름"과 대시보드 히트맵 미니그래프용.

네이버 분봉은 09:00(정규장)부터만 내려주므로, 개장 전 구간(NXT 프리마켓 08:00~08:50)은 토스 1분봉에서
받아 상세·배치 분봉 응답에만 합친다. 정규장 분봉 테이블(intraday_prices)이 아니라 별도 테이블(premarket_prices,
확정 표시는 premarket_days)에 저장한다 — 목표가 알림·종목 발굴 지표가 intraday_prices에 정규장 분봉만 있다고
전제하므로 그 소비처까지 바뀌지 않게 하기 위함이다.

- 그날 값이 확정되면(09:00 이후 조회, NXT 미거래 판별) DB에 저장해, 지난 날짜(주말에 보는 금요일 차트 등)에도 보인다.
- 지난 날짜인데 저장분이 없으면(앱이 그날 꺼져 있었음 등) 토스에서 그날 09:00 이전 1분봉을 한 번 받아 저장한다.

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
from datetime import date, datetime, time

import httpx

from app import config, timeutil
from app.services import repository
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
# 지난 날짜(확정분, DB와 같은 값): (ticker, date) → bars. 조회 실패한 지난 날짜는 잠시 다시 부르지 않는다.
_past_cache: dict[tuple[str, str], list[dict]] = {}
_past_failed: dict[tuple[str, str], float] = {}
PAST_RETRY_SECONDS = 300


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


def _valid(ticker: str) -> bool:
    return bool(config.TOSS_CLIENT_ID and config.TOSS_CLIENT_SECRET) and is_valid_ticker(ticker)


async def _fetch(ticker: str, now: datetime, day: date | None = None) -> tuple[list[dict], bool]:
    """(day(기본 오늘) 개장 전 분봉, NXT 미거래로 보이는지)."""
    target = day or now.date()
    open_at = datetime.combine(target, timeutil.MARKET_OPEN, tzinfo=timeutil.KST)
    before = min(now.replace(microsecond=0), open_at)
    payload = await toss_client.get(
        "/api/v1/candles",
        params={"symbol": ticker, "interval": "1m", "count": MINUTE_COUNT, "before": before.isoformat()},
    )
    candles = (payload.get("result") or {}).get("candles") or []
    iso = target.isoformat()
    bars = _filter_premarket(candles, iso)
    return bars, (not bars and _looks_non_nxt(candles, iso))


def _applicable(ticker: str, now: datetime) -> bool:
    """오늘 개장 전 분봉을 조회할 대상인지(평일 08:00 이후 + 토스 키 + 올바른 티커)."""
    if now.weekday() >= 5 or now.time() < time(8, 0):
        return False
    return _valid(ticker)


def _past_applicable(ticker: str, day: str, today: str) -> bool:
    """지난 날짜 개장 전 분봉을 볼 대상인지(오늘 이전 평일 + 토스 키 + 올바른 티커)."""
    try:
        d = date.fromisoformat(day)
    except (TypeError, ValueError):
        return False
    return day < today and d.weekday() < 5 and _valid(ticker)


def _is_fresh(cached: dict | None, today: str) -> bool:
    return bool(cached) and cached["date"] == today and (
        cached["final"] or _mono() - cached["fetched_at"] < REFRESH_SECONDS
    )


async def _load_stored(pairs: list[tuple[str, str]]) -> dict[tuple[str, str], list[dict]]:
    try:
        return await asyncio.to_thread(repository.get_premarket_days, pairs)
    except Exception as exc:  # noqa: BLE001 - DB 문제로 차트가 막히지 않게
        logger.warning("저장된 개장 전 분봉 조회 실패: %s", exc)
        return {}


async def _store(ticker: str, day: str, bars: list[dict]) -> None:
    try:
        await asyncio.to_thread(repository.save_premarket_day, ticker, day, bars)
    except Exception as exc:  # noqa: BLE001 - 저장 실패해도 화면 응답은 그대로
        logger.warning("개장 전 분봉 저장 실패(%s %s): %s", ticker, day, exc)


async def load_stored(pairs: list[tuple[str, str]]) -> None:
    """지난 날짜 (종목, 날짜)의 저장분을 메모리로 올린다(peek_premarket_bars가 즉시 읽을 수 있게)."""
    missing = [p for p in dict.fromkeys(pairs) if p not in _past_cache]
    if missing:
        _past_cache.update(await _load_stored(missing))


async def _get_today(ticker: str, now: datetime) -> list[dict]:
    if not _applicable(ticker, now):
        return []
    today = now.date().isoformat()

    lock = _locks.setdefault(ticker, asyncio.Lock())
    async with lock:   # 같은 종목 동시 요청이 토스를 중복 호출하지 않게
        cached = _cache.get(ticker)
        if _is_fresh(cached, today):
            return list(cached["bars"])
        if not cached or cached["date"] != today:
            # 앱을 다시 켠 경우 등: 오늘 이미 확정해 저장한 값이 있으면 토스를 부르지 않는다.
            stored = (await _load_stored([(ticker, today)])).get((ticker, today))
            if stored is not None:
                # 저장분만으로는 NXT 미거래인지 알 수 없다(개장 전 체결만 없는 NXT 종목도 0개로 저장된다) —
                # non_nxt로 두면 그 종목의 애프터 보충 수집이 빠지므로 보수적으로 False로 둔다.
                _cache[ticker] = {
                    "date": today, "fetched_at": _mono(), "bars": stored, "final": True,
                    "non_nxt": False,
                }
                return list(stored)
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
        final = non_nxt or now.time() >= timeutil.MARKET_OPEN
        _cache[ticker] = {
            "date": today,
            "fetched_at": _mono(),
            "bars": bars,
            "final": final,
            "non_nxt": non_nxt,
        }
        if final:
            await _store(ticker, today, bars)
        return list(bars)


async def _get_past(ticker: str, day: str, now: datetime) -> list[dict]:
    key = (ticker, day)
    if key in _past_cache:
        return list(_past_cache[key])
    if not _past_applicable(ticker, day, now.date().isoformat()):
        return []
    lock = _locks.setdefault(ticker, asyncio.Lock())
    async with lock:
        if key in _past_cache:
            return list(_past_cache[key])
        stored = (await _load_stored([key])).get(key)
        if stored is not None:
            _past_cache[key] = stored
            return list(stored)
        failed_at = _past_failed.get(key)
        if failed_at is not None and _mono() - failed_at < PAST_RETRY_SECONDS:
            return []
        try:
            bars, _ = await _fetch(ticker, now, date.fromisoformat(day))
        except (TossAuthError, httpx.HTTPError, KeyError, ValueError, TypeError) as exc:
            logger.warning("지난 날짜 개장 전 분봉 조회 실패(%s %s): %s", ticker, day, exc)
            _past_failed[key] = _mono()
            return []
        _past_failed.pop(key, None)
        _past_cache[key] = bars
        await _store(ticker, day, bars)
        return list(bars)


async def get_premarket_bars(ticker: str, day: str | None = None) -> list[dict]:
    """day(기본 오늘)의 개장 전(08:00~08:49) 1분봉을 시간순으로 반환한다. 해당 없으면 빈 목록."""
    now = _now_kst()
    today = now.date().isoformat()
    if day is None or day == today:
        return await _get_today(ticker, now)
    return await _get_past(ticker, day, now)


async def get_premarket_bars_within(
    ticker: str, day: str | None = None, timeout: float = DETAIL_WAIT_SECONDS
) -> list[dict]:
    """get_premarket_bars를 timeout까지만 기다린다. 넘으면 캐시 값을 돌려주고 조회는 백그라운드에서 마저 끝낸다."""
    task = asyncio.ensure_future(get_premarket_bars(ticker, day))
    try:
        return await asyncio.wait_for(asyncio.shield(task), timeout)
    except asyncio.TimeoutError:
        _pending.add(task)
        task.add_done_callback(_pending.discard)
        return peek_premarket_bars(ticker, day)


def is_known_non_nxt(ticker: str) -> bool:
    """오늘 조회로 NXT 미거래(애프터 체결 없음)로 판별된 종목인지. 조회 전이면 False."""
    cached = _cache.get(ticker)
    return bool(cached and cached["date"] == today_kst() and cached.get("non_nxt"))


def peek_premarket_bars(ticker: str, day: str | None = None) -> list[dict]:
    """메모리에 있는 개장 전 분봉만 즉시 반환한다(토스·DB 호출 없음, 히트맵 배치용).

    지난 날짜는 load_stored로 저장분을 먼저 올려 둔 뒤 부른다.
    """
    now = _now_kst()
    today = now.date().isoformat()
    if day is not None and day != today:
        return list(_past_cache.get((ticker, day), []))
    if not _applicable(ticker, now):
        return []
    cached = _cache.get(ticker)
    if not cached or cached["date"] != today:
        return []
    return list(cached["bars"])


def warm_premarket(tickers: list[str], days: dict[str, str | None] | None = None) -> None:
    """캐시가 없거나 갱신할 때가 된 종목의 개장 전 분봉을 백그라운드에서 순차로 받아 둔다.

    days(종목 → 화면에 보이는 분봉 날짜)가 오늘 이전이면 그 날짜 분봉을 채운다(저장분이 없을 때만 토스 호출).
    이벤트 루프 안에서 호출해야 한다. 이미 데우는 중이면 새로 띄우지 않는다(다음 호출 때 남은 종목을 이어 받음).
    """
    global _warm_task
    now = _now_kst()
    today = now.date().isoformat()
    days = days or {}
    targets: list[tuple[str, str | None]] = []
    for t in dict.fromkeys(tickers):
        if _applicable(t, now) and not _is_fresh(_cache.get(t), today):
            targets.append((t, None))
        day = days.get(t)
        if day and day < today and (t, day) not in _past_cache and _past_applicable(t, day, today):
            failed_at = _past_failed.get((t, day))
            if failed_at is None or _mono() - failed_at >= PAST_RETRY_SECONDS:
                targets.append((t, day))
    if not targets or (_warm_task is not None and not _warm_task.done()):
        return

    async def _run() -> None:
        for ticker, day in targets:
            try:
                await get_premarket_bars(ticker, day)
            except Exception as exc:  # noqa: BLE001 - 한 종목 실패로 나머지를 멈추지 않는다
                logger.warning("개장 전 분봉 백그라운드 조회 실패(%s): %s", ticker, exc)

    _warm_task = asyncio.get_running_loop().create_task(_run())

"""DB 타임스탬프(UTC) → 표시용 KST 변환, 장 시간 판정 유틸.

SQLite `datetime('now')`는 **UTC** 기준 naive 문자열('YYYY-MM-DD HH:MM:SS')로 저장된다.
프론트는 이 값을 `new Date()`로 파싱해 로컬 시각으로 표시하므로, 그대로 내보내면
9시간 어긋난 시각이 보인다. API 경계에서 KST 오프셋(+09:00)이 붙은 ISO8601로
변환해 내보내고, DB 저장 규약(UTC)은 그대로 둔다.

장 개장/마감 시각은 스케줄러·발굴 수집·카탈로그 수집 세 곳에서 각각 정의돼 있었다.
'종가가 확정됐는가'를 판단하는 기준이 갈라지면 화면 값의 기준일이 어긋나므로 여기 모은다.
"""
from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

KST = ZoneInfo("Asia/Seoul")

MARKET_OPEN = time(9, 0)
MARKET_CLOSE = time(15, 40)   # 종가 확정 시각


def is_market_hours(now: datetime | None = None) -> bool:
    """평일 정규장 시간(09:00~15:40 KST) 여부."""
    now = (now or datetime.now(KST)).astimezone(KST)
    if now.weekday() >= 5:  # 5=토, 6=일
        return False
    return MARKET_OPEN <= now.time() <= MARKET_CLOSE


def is_close_confirmed(now: datetime | None = None) -> bool:
    """종가가 확정된 시점인지. 장중이면 False.

    네이버 실시간 스냅샷(marketValue)을 종가로 저장해도 되는지 판단하는 데 쓴다.
    휴장일(공휴일)은 달력이 없어 장중으로 보수적으로 판정될 수 있는데, 그 경우
    스냅샷을 덮어쓰지 않고 기존 확정값을 유지하므로 값이 틀어지지는 않는다.
    """
    return not is_market_hours(now)


def last_market_close(now: datetime | None = None) -> datetime:
    """가장 최근 장 마감(확정) 시각. 평일 15:40 이후면 오늘, 아니면 직전 평일 15:40.

    공휴일 달력은 없어 휴장일도 평일로 본다 — 휴장일에 판정하면 '그날 마감분'을 기대하게
    되지만, 그 경우 수집해도 새 데이터가 없을 뿐 값이 틀어지지는 않는다.
    """
    now = (now or datetime.now(KST)).astimezone(KST)
    if now.weekday() < 5 and now.time() >= MARKET_CLOSE:
        return datetime.combine(now.date(), MARKET_CLOSE, tzinfo=KST)
    day = now.date() - timedelta(days=1)
    while day.weekday() >= 5:  # 토(5)/일(6) 건너뜀
        day -= timedelta(days=1)
    return datetime.combine(day, MARKET_CLOSE, tzinfo=KST)


# 정규장 체결 구간의 끝(포함). 15:30 종가 단일가 체결까지 정규장으로 본다.
REGULAR_SESSION_END = time(15, 30, 59)


def trade_session(at: datetime) -> str:
    """체결 시각(KST)이 속한 구간: 'pre'(09:00 전) | 'regular'(09:00:00~15:30:59) | 'after'.

    토스 trade:kr 체결은 KRX 정규장과 NXT 프리·정규·애프터마켓을 합산해 푸시한다. 시가·고가·
    저가와 오늘 봉은 정규장 체결로만 만들고, 그 밖의 체결은 현재가에만 반영해 구간을 표시한다.
    공휴일 달력은 없어 고려하지 않는다(휴장일엔 체결 자체가 없다).
    """
    t = at.astimezone(KST).time()
    if t < MARKET_OPEN:
        return "pre"
    if t <= REGULAR_SESSION_END:
        return "regular"
    return "after"


def previous_weekday(day: date) -> date:
    """직전 평일(전 거래일). 공휴일 달력은 없어 평일 휴장일도 거래일로 본다."""
    day -= timedelta(days=1)
    while day.weekday() >= 5:  # 토(5)/일(6) 건너뜀
        day -= timedelta(days=1)
    return day


def session_date(at: datetime | None = None) -> date:
    """그 시각 기준 '가장 최근에 열린' 정규장 날짜.

    평일 09:00 이후면 그날(장중이든 마감 후든), 장 시작 전·주말이면 직전 평일이다.
    종목 목록 스냅샷의 등락률(금일 등락률)이 어느 날 값인지 판정하는 데 쓴다.
    """
    at = (at or datetime.now(KST)).astimezone(KST)
    if at.weekday() < 5 and at.time() >= MARKET_OPEN:
        return at.date()
    return previous_weekday(at.date())


def parse_db_timestamp(value) -> datetime | None:
    """DB 타임스탬프를 aware datetime으로 파싱. 실패하면 None.

    오프셋이 없는 값은 UTC(SQLite `datetime('now')` 규약)로 간주한다.
    """
    if value is None:
        return None
    if isinstance(value, datetime):
        parsed = value
    else:
        try:
            parsed = datetime.fromisoformat(str(value).replace(" ", "T").split(".")[0])
        except ValueError:
            return None
    return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed


def to_kst_iso(value) -> str | None:
    """DB 타임스탬프를 KST ISO8601(+09:00)로 변환. 파싱 불가면 원문을 그대로 둔다."""
    parsed = parse_db_timestamp(value)
    if parsed is None:
        return value if isinstance(value, str) else None
    return parsed.astimezone(KST).isoformat()

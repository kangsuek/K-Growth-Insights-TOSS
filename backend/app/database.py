"""SQLite connection helper and schema initialization."""
from __future__ import annotations

import logging
import os
import sqlite3
from contextlib import contextmanager
from datetime import date
from pathlib import Path

from app import config, timeutil
from app.config import DATABASE_PATH

logger = logging.getLogger(__name__)

SCHEMA = """
CREATE TABLE IF NOT EXISTS stocks (
    ticker              TEXT PRIMARY KEY,
    name                TEXT NOT NULL,
    type                TEXT NOT NULL DEFAULT 'STOCK',   -- STOCK | ETF
    theme               TEXT,
    purchase_date       TEXT,      -- 구매일(YYYY-MM-DD, 선택)
    purchase_price      REAL,      -- 매입 평균가(선택)
    quantity            INTEGER,   -- 보유 수량(선택)
    search_keyword      TEXT,      -- 뉴스 검색 키워드(선택)
    relevance_keywords  TEXT,      -- 관련 키워드 JSON 배열(선택)
    sort_order          INTEGER,   -- 사용자 지정 정렬 순서
    updated_at          TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS prices (
    ticker        TEXT NOT NULL,
    date          TEXT NOT NULL,
    open_price    REAL,
    high_price    REAL,
    low_price     REAL,
    close_price   REAL,
    volume        INTEGER,
    change_pct    REAL,
    -- 이 행을 수집한 시각(UTC). '마지막 수집일시' 집계에 쓴다.
    updated_at    TEXT,
    PRIMARY KEY (ticker, date)
);

CREATE TABLE IF NOT EXISTS trading_flow (
    ticker             TEXT NOT NULL,
    date               TEXT NOT NULL,
    individual_net     INTEGER,
    institutional_net  INTEGER,
    foreign_net        INTEGER,
    foreign_hold_ratio REAL,
    -- 이 행을 수집한 시각(UTC). '마지막 수집일시' 집계에 쓴다.
    updated_at         TEXT,
    PRIMARY KEY (ticker, date)
);

CREATE TABLE IF NOT EXISTS intraday_prices (
    ticker      TEXT NOT NULL,
    datetime    TEXT NOT NULL,
    open_price  REAL,
    high_price  REAL,
    low_price   REAL,
    price       REAL,
    volume      INTEGER,
    PRIMARY KEY (ticker, datetime)
);

-- NXT 개장 전(08:00~08:49) 1분봉: 토스 캔들. 정규장 분봉(intraday_prices)과 분리해 둔다 —
-- 목표가 알림·종목 발굴 지표는 intraday_prices에 정규장 봉만 있다고 보고 계산하기 때문이다.
CREATE TABLE IF NOT EXISTS premarket_prices (
    ticker      TEXT NOT NULL,
    datetime    TEXT NOT NULL,
    open_price  REAL,
    high_price  REAL,
    low_price   REAL,
    price       REAL,
    volume      INTEGER,
    PRIMARY KEY (ticker, datetime)
);

-- 개장 전 분봉 조회가 끝난(확정된) 종목·날짜. bar_count=0이면 그날 개장 전 체결이 없었다(NXT 미거래 등) —
-- 지난 날짜를 열 때마다 토스를 다시 부르지 않게 한다.
CREATE TABLE IF NOT EXISTS premarket_days (
    ticker      TEXT NOT NULL,
    date        TEXT NOT NULL,
    bar_count   INTEGER NOT NULL,
    PRIMARY KEY (ticker, date)
);

-- 주식 요약 펀더멘털: 종목당 최신 스냅샷 1건 (히스토리 시계열 아님)
CREATE TABLE IF NOT EXISTS stock_fundamentals (
    ticker         TEXT PRIMARY KEY,
    per            REAL,
    pbr            REAL,
    eps            REAL,
    bps            REAL,
    est_per        REAL,
    est_eps        REAL,
    dividend_yield REAL,
    dividend       REAL,
    foreign_rate   REAL,
    high_52w       REAL,
    low_52w        REAL,
    market_value   TEXT,   -- '1,514조 1,862억' 형태의 표시용 문자열
    updated_at     TEXT DEFAULT (datetime('now'))
);

-- ETF 핵심지표: 종목당 최신 스냅샷 1건
CREATE TABLE IF NOT EXISTS etf_fundamentals (
    ticker         TEXT PRIMARY KEY,
    issuer_name    TEXT,
    market_value   TEXT,   -- 조/억 표기 표시용 문자열
    nav            REAL,
    total_nav      TEXT,   -- 조/억 표기 표시용 문자열
    deviation_rate REAL,   -- 괴리율(부호 반영)
    total_fee      REAL,   -- 총보수(%)
    dividend_yield REAL,
    return_1m      REAL,
    return_3m      REAL,
    return_1y      REAL,
    updated_at     TEXT DEFAULT (datetime('now'))
);

-- ETF 구성종목 Top10: 종목당 최대 10행. 수집 시 전체 삭제 후 재삽입한다.
CREATE TABLE IF NOT EXISTS etf_holdings (
    ticker      TEXT NOT NULL,
    seq         INTEGER NOT NULL,
    item_code   TEXT,
    item_name   TEXT,
    weight      REAL,   -- 편입 비중(%)
    updated_at  TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (ticker, seq)
);

-- 종목 발굴(Screening)용 전체 종목 카탈로그(유니버스). 워치리스트(stocks)와 별개.
-- '종목목록수집'이 KOSPI/KOSDAQ 시총 상위 종목을 이 테이블에 적재한다.
CREATE TABLE IF NOT EXISTS stock_catalog (
    ticker             TEXT PRIMARY KEY,
    name               TEXT NOT NULL,
    type               TEXT NOT NULL DEFAULT 'STOCK',   -- STOCK | ETF
    market             TEXT,      -- KOSPI | KOSDAQ
    sector             TEXT,      -- 섹터/테마(발굴 그룹핑)
    is_active          INTEGER DEFAULT 1,
    market_value       INTEGER,   -- 시가총액(상위 N 선별용, 종목목록수집 시 스냅샷)
    close_price        REAL,      -- 최신 종가(스크리닝용 스냅샷, 장중엔 직전 확정 거래일 값 유지)
    daily_change_pct   REAL,      -- 종가 기준 등락률(위와 동일하게 장중엔 확정값만 갱신)
    price_date         TEXT,      -- 위 종가·등락률·거래량의 거래일(YYYY-MM-DD)
    prev_change_pct    REAL,      -- 그 직전 확정 등락률 — '전거래일 등락률' 표시용
    prev_change_date   TEXT,      -- prev_change_pct의 거래일
    live_change_pct    REAL,      -- 금일(실시간) 등락률 — 장중에도 매 수집마다 그대로 갱신
    live_updated_at    TEXT,      -- live_change_pct 갱신 시각(UTC) — 화면에 '기준 시각'으로 표시
    volume             INTEGER,
    weekly_return      REAL,      -- 주간 수익률
    monthly_return     REAL,      -- 월간 수익률
    ytd_return         REAL,      -- 연초대비 수익률
    ytd_base_date      TEXT,      -- YTD 기준일(전년도 마지막 거래일) — 딥페이징 캐시
    ytd_base_price     REAL,      -- YTD 기준가
    metrics_date       TEXT,      -- 위 지표들의 기준 거래일(가격·수급이 같은 날인지 확인용)
    -- 연초 이후 추세 지속성(services/metrics.py trend_metrics). ytd_return만으로는
    -- 폭락 후 반등도 +로 잡혀 '꾸준한 상승'을 가릴 수 없어 함께 저장한다.
    trend_r2           REAL,      -- 로그종가 회귀 설명력(%) — 직선처럼 올랐는가
    trend_mdd          REAL,      -- 연초 이후 최대 낙폭(%) — 도중에 무너진 적 있는가
    trend_win_rate     REAL,      -- 월별 수익률 중 양수 비율(%)
    trend_above_ma     REAL,      -- 종가가 20일 이동평균 위였던 날 비율(%)
    foreign_net        INTEGER,   -- 최근 외국인 순매수
    institutional_net  INTEGER,   -- 최근 기관 순매수
    flow_date          TEXT,      -- 위 수급의 거래일(마감 직후엔 가격 기준일보다 하루 늦을 수 있음)
    -- 전일 대비 기술적 신호 변화(services/metrics.py). '추세 전환 확인 필요' 필터용.
    macd_cross_signal  TEXT,      -- 'golden' | 'dead' | NULL
    rsi_zone_entered   TEXT,      -- 'overbought' | 'oversold' | NULL
    catalog_updated_at TEXT,      -- 지표 갱신 시각
    -- 금일(장중) 추세(services/metrics.py intraday_trend_metrics). '금일 지속 상승' 필터용.
    -- 분 단위로 바뀌어 딥수집과 별개로 '금일 추세 갱신'(분봉만 수집)으로도 갱신한다.
    intraday_date       TEXT,     -- 분봉 세션 날짜(장 시작 전이면 직전 거래일)
    intraday_return     REAL,     -- 시가 대비 현재가(%)
    intraday_r2         REAL,     -- 분봉 추세선 설명력(%, 우하향이면 NULL)
    intraday_mdd        REAL,     -- 장중 고점 대비 최대 낙폭(%)
    intraday_above_open REAL,     -- 시가 위에 있었던 분봉 비율(%)
    intraday_updated_at TEXT,     -- 분봉 지표 갱신 시각(UTC)
    updated_at         TEXT DEFAULT (datetime('now'))
);

-- 가격/신호 알림 규칙. 사용자가 임의 개수를 만들 수 있어(같은 종목에 같은 유형
-- 규칙을 여러 개 둘 수도 있음) 이 테이블만 예외적으로 surrogate PK를 쓴다 —
-- 다른 테이블처럼 (ticker, ...) 자연키로는 표현이 안 된다.
CREATE TABLE IF NOT EXISTS alert_rules (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker             TEXT NOT NULL,
    rule_type          TEXT NOT NULL,   -- price_above | price_below | rsi_zone | macd_cross
    target_price       REAL,            -- price_above/price_below 전용
    status             TEXT NOT NULL DEFAULT 'active',  -- active | triggered | disabled
    created_at         TEXT DEFAULT (datetime('now')),
    last_triggered_at  TEXT
);

-- 알림 발생 이력. basis는 어떤 데이터 기준으로 판정했는지를 남긴다(확정/실시간
-- 구분 — CLAUDE.md '실시간 vs 확정 데이터 기준' 참고).
CREATE TABLE IF NOT EXISTS alert_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id       INTEGER NOT NULL,
    ticker        TEXT NOT NULL,
    rule_type     TEXT NOT NULL,
    message       TEXT NOT NULL,
    value         REAL,             -- 트리거 시점 가격/RSI 스냅샷
    basis         TEXT NOT NULL,    -- intraday_live | daily_live | daily_confirmed
    triggered_at  TEXT DEFAULT (datetime('now')),
    read_at       TEXT              -- NULL이면 미확인
);

-- 매수/매도 거래내역. stocks.purchase_price/quantity/purchase_date는 이 테이블로부터
-- 재계산되는 파생 캐시다(services/transactions.py). 종목당 여러 건일 수 있어(같은 종목을
-- 여러 번 매수/매도) alert_rules처럼 예외적으로 surrogate PK를 쓴다.
CREATE TABLE IF NOT EXISTS stock_transactions (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker            TEXT NOT NULL,
    transaction_type  TEXT NOT NULL,   -- BUY | SELL
    transaction_date  TEXT NOT NULL,   -- YYYY-MM-DD
    price             REAL NOT NULL,
    quantity          INTEGER NOT NULL,
    realized_pnl      REAL,            -- SELL 전용: (매도가-그 시점 평단가)×수량
    note              TEXT,
    created_at        TEXT DEFAULT (datetime('now'))
);

-- 종목 뉴스: 네이버 검색 API. link를 종목 내 고유키로 사용해 중복을 막는다.
CREATE TABLE IF NOT EXISTS news (
    ticker      TEXT NOT NULL,
    title       TEXT NOT NULL,
    link        TEXT NOT NULL,
    description TEXT,
    pub_date    TEXT,   -- ISO8601 (파싱 실패 시 원문 문자열)
    updated_at  TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (ticker, link)
);

CREATE INDEX IF NOT EXISTS idx_prices_ticker_date
    ON prices (ticker, date DESC);
CREATE INDEX IF NOT EXISTS idx_news_ticker_date
    ON news (ticker, pub_date DESC);
CREATE INDEX IF NOT EXISTS idx_flow_ticker_date
    ON trading_flow (ticker, date DESC);
CREATE INDEX IF NOT EXISTS idx_intraday_ticker_dt
    ON intraday_prices (ticker, datetime);
CREATE INDEX IF NOT EXISTS idx_alert_rules_ticker
    ON alert_rules (ticker, status);
CREATE INDEX IF NOT EXISTS idx_alert_events_ticker
    ON alert_events (ticker, triggered_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_ticker_date
    ON stock_transactions (ticker, transaction_date);
"""


@contextmanager
def get_connection():
    """Yield a SQLite connection with row access by column name.

    병렬 수집(collect-all)에서 여러 스레드가 동시에 쓰기를 시도하므로 WAL 모드와
    busy_timeout으로 잠금 대기를 허용해 'database is locked' 오류를 피한다.
    """
    Path(DATABASE_PATH).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DATABASE_PATH, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


# 기존 stocks 테이블에 나중에 추가된 컬럼(구버전 DB 마이그레이션용).
_STOCKS_ADDED_COLUMNS = {
    "purchase_date": "TEXT",
    "purchase_price": "REAL",
    "quantity": "INTEGER",
    "search_keyword": "TEXT",
    "relevance_keywords": "TEXT",
    "sort_order": "INTEGER",
}


# 기존 stock_catalog에 나중에 추가된 스크리닝 컬럼(구버전 DB 마이그레이션용).
_CATALOG_ADDED_COLUMNS = {
    "sector": "TEXT",
    "is_active": "INTEGER DEFAULT 1",
    "market_value": "INTEGER",
    "close_price": "REAL",
    "daily_change_pct": "REAL",
    "price_date": "TEXT",
    "prev_change_pct": "REAL",
    "prev_change_date": "TEXT",
    "live_change_pct": "REAL",
    "live_updated_at": "TEXT",
    "volume": "INTEGER",
    "weekly_return": "REAL",
    "monthly_return": "REAL",
    "ytd_return": "REAL",
    "ytd_base_date": "TEXT",
    "ytd_base_price": "REAL",
    "metrics_date": "TEXT",
    "trend_r2": "REAL",
    "trend_mdd": "REAL",
    "trend_win_rate": "REAL",
    "trend_above_ma": "REAL",
    "foreign_net": "INTEGER",
    "institutional_net": "INTEGER",
    "flow_date": "TEXT",
    "macd_cross_signal": "TEXT",
    "rsi_zone_entered": "TEXT",
    "catalog_updated_at": "TEXT",
    "intraday_date": "TEXT",
    "intraday_return": "REAL",
    "intraday_r2": "REAL",
    "intraday_mdd": "REAL",
    "intraday_above_open": "REAL",
    "intraday_updated_at": "TEXT",
}


# 시세·매매동향에 나중에 추가된 수집 시각 컬럼(구버전 DB 마이그레이션용).
# 기존 행은 NULL로 남고, 다음 수집 때 채워진다.
_TIMESTAMP_ADDED_COLUMNS = {
    "prices": {"updated_at": "TEXT"},
    "trading_flow": {"updated_at": "TEXT"},
}


def _migrate(conn) -> None:
    """기존 DB에 없는 컬럼을 추가한다(멱등). SQLite는 컬럼 IF NOT EXISTS가 없어 직접 확인."""
    for table, columns in _TIMESTAMP_ADDED_COLUMNS.items():
        existing_cols = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
        if not existing_cols:
            continue
        for col, coltype in columns.items():
            if col not in existing_cols:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {coltype}")
                logger.info("Migrated: added %s.%s", table, col)
    existing = {row["name"] for row in conn.execute("PRAGMA table_info(stocks)")}
    for col, coltype in _STOCKS_ADDED_COLUMNS.items():
        if col not in existing:
            conn.execute(f"ALTER TABLE stocks ADD COLUMN {col} {coltype}")
            logger.info("Migrated: added stocks.%s", col)
    cat_existing = {row["name"] for row in conn.execute("PRAGMA table_info(stock_catalog)")}
    if cat_existing:  # 테이블이 이미 있는 경우에만 컬럼 보강
        for col, coltype in _CATALOG_ADDED_COLUMNS.items():
            if col not in cat_existing:
                conn.execute(f"ALTER TABLE stock_catalog ADD COLUMN {col} {coltype}")
                logger.info("Migrated: added stock_catalog.%s", col)
        _backfill_catalog_price_date(conn)


def _backfill_catalog_price_date(conn) -> None:
    """price_date가 비어 있는 행의 거래일을 채운다(매 기동, 멱등).

    딥수집 행은 지표 기준일(metrics_date)과 같고, 나머지는 확정 스냅샷을 저장한 시각
    (updated_at, UTC)이 속한 '가장 최근 장 마감'의 날짜다(장중엔 updated_at을 쓰지 않으므로
    updated_at은 늘 확정 수집 시각이다). 두 규칙 모두 수집 경로가 쓰는 값과 같아서, 컬럼
    추가 직후 1회가 아니라 매번 돌려도 이미 채워진 값을 바꾸지 않고 빈 칸만 메운다
    (컬럼만 추가되고 백필이 중단된 DB도 다음 기동에 복구된다).
    """
    cols = {row["name"] for row in conn.execute("PRAGMA table_info(stock_catalog)")}
    if {"catalog_updated_at", "metrics_date"} <= cols:
        conn.execute(
            "UPDATE stock_catalog SET price_date = metrics_date WHERE price_date IS NULL "
            "AND catalog_updated_at IS NOT NULL AND metrics_date IS NOT NULL")
    if not {"updated_at", "close_price"} <= cols:
        return
    rows = conn.execute(
        "SELECT ticker, updated_at FROM stock_catalog "
        "WHERE price_date IS NULL AND updated_at IS NOT NULL AND close_price IS NOT NULL"
    ).fetchall()
    updates = []
    for r in rows:
        at = timeutil.parse_db_timestamp(r["updated_at"])
        if at is not None:
            updates.append((timeutil.last_market_close(at).date().isoformat(), r["ticker"]))
    conn.executemany("UPDATE stock_catalog SET price_date=? WHERE ticker=?", updates)
    if updates:
        logger.info("Backfilled stock_catalog.price_date (%d rows)", len(updates))


def _migrate_legacy_purchase_data(conn) -> None:
    """기존 stocks.purchase_price/quantity를 최초 매수 거래 1건으로 변환한다.

    종목별로 이미 거래내역이 하나라도 있으면 건너뛴다 — 재실행해도 안전하고(멱등),
    사용자가 나중에 거래를 전부 지워도(그때 purchase_price가 이미 NULL로 정리됨)
    되살아나지 않는다.
    """
    rows = conn.execute(
        "SELECT ticker, purchase_date, purchase_price, quantity FROM stocks "
        "WHERE purchase_price IS NOT NULL AND quantity IS NOT NULL AND quantity > 0"
    ).fetchall()
    migrated = 0
    for r in rows:
        exists = conn.execute(
            "SELECT 1 FROM stock_transactions WHERE ticker = ? LIMIT 1", (r["ticker"],)
        ).fetchone()
        if exists:
            continue
        conn.execute(
            """INSERT INTO stock_transactions
               (ticker, transaction_type, transaction_date, price, quantity, note)
               VALUES (?, 'BUY', ?, ?, ?, '기존 데이터에서 자동 이전')""",
            (r["ticker"], r["purchase_date"] or date.today().isoformat(),
             r["purchase_price"], r["quantity"]),
        )
        migrated += 1
    if migrated:
        logger.info("레거시 매입정보 %d건을 거래내역으로 이전", migrated)


def init_db() -> None:
    """Create tables/indexes if they do not exist (idempotent)."""
    Path(DATABASE_PATH).parent.mkdir(parents=True, exist_ok=True)
    with get_connection() as conn:
        # WAL 모드: 읽기와 쓰기 동시성 향상(병렬 수집 시 잠금 경합 감소).
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(SCHEMA)
        _migrate(conn)  # 스크리닝 컬럼 보강 후에 인덱스 생성
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_catalog_screening "
            "ON stock_catalog (type, is_active, weekly_return)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_catalog_sector ON stock_catalog (sector, is_active)"
        )
        _migrate_legacy_purchase_data(conn)
    _restrict_permissions()
    logger.info("Database initialized at %s", DATABASE_PATH)


def _restrict_permissions() -> None:
    """DB(보유 종목·거래내역)를 같은 기기의 다른 사용자 계정이 읽지 못하게 소유자 전용으로 둔다.

    DB 파일과 WAL/SHM은 0600(SQLite는 새 WAL/SHM을 DB 파일 권한으로 만든다). 폴더는 기본 위치
    (backend/data — 백업본·api_keys.json도 함께 있음)일 때만 0700으로 바꾼다. 사용자가 DATABASE_PATH로
    다른 경로를 지정했다면 공유 폴더일 수 있어 폴더 권한은 건드리지 않는다. Windows에서는 영향 없음.
    """
    db = Path(DATABASE_PATH)
    try:
        for f in (db, Path(f"{db}-wal"), Path(f"{db}-shm")):
            if f.exists():
                os.chmod(f, 0o600)
        if db.parent.resolve() == Path(config.DATA_DIR).resolve():
            os.chmod(db.parent, 0o700)
    except OSError:
        logger.warning("DB 파일 권한 설정 실패", exc_info=True)

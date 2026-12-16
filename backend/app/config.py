"""Application settings loaded from environment (.env supported)."""
from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent.parent  # backend/
PROJECT_ROOT = BASE_DIR.parent
DATA_DIR = BASE_DIR / "data"
CONFIG_DIR = BASE_DIR / "config"


def _resolve_path(value: str) -> str:
    """상대 경로를 프로젝트 루트 기준으로 고정 해석한다.

    .env의 `DATABASE_PATH=backend/data/kgrowth.db`는 프로젝트 루트 기준 경로인데,
    백엔드는 `cd backend && uvicorn ...`으로 실행돼 cwd가 backend/다. 그대로 두면
    `backend/backend/data/kgrowth.db`로 해석돼 DB가 두 벌로 갈라진다.
    """
    path = Path(value)
    return str(path if path.is_absolute() else (PROJECT_ROOT / path).resolve())


DATABASE_PATH = _resolve_path(os.getenv("DATABASE_PATH", str(DATA_DIR / "kgrowth.db")))
STOCKS_CONFIG_PATH = _resolve_path(
    os.getenv("STOCKS_CONFIG_PATH", str(CONFIG_DIR / "stocks.json"))
)

# 사용자 데이터(API 키 등)를 저장할 디렉터리. 항상 DB와 같은 곳에 둔다.
# 데스크톱 앱(Electron)은 DATABASE_PATH를 userData 아래로 지정하는데, 여기서
# BASE_DIR/data를 쓰면 읽기 전용이어야 하는 .app 번들 안에 파일을 쓰게 되고
# 재설치(DMG) 때 함께 지워진다.
APP_DATA_DIR = Path(DATABASE_PATH).parent

# CORS origins for the Vite dev server
CORS_ORIGINS = os.getenv(
    "CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"
).split(",")

# 백엔드가 받아들이는 Host 헤더 목록(포트 제외, 쉼표 구분). DNS 리바인딩 방어용이다:
# 악성 웹페이지가 자기 도메인을 127.0.0.1로 바꿔 붙여도 Host는 그 도메인으로 남아 여기서 막힌다.
# Vite 프록시(changeOrigin)·Electron 프록시는 Host를 localhost로 보내므로 기본값으로 충분하다.
# BACKEND_HOST=0.0.0.0으로 LAN IP 직접 접속을 허용할 때는 그 IP를 추가하거나 '*'(검사 끔)로 둔다.
ALLOWED_HOSTS = [
    h.strip().lower()
    for h in os.getenv("ALLOWED_HOSTS", "localhost,127.0.0.1,::1").split(",")
    if h.strip()
]

# 상태 변경 요청(POST·PUT·PATCH·DELETE)에 X-Requested-With 헤더를 요구할지(CSRF 방어,
# app/security.py CsrfGuardMiddleware). 테스트에서만 끈다.
CSRF_HEADER_REQUIRED = True

# 토스증권 Open API 자격증명(실시간 시세용). 저장소 루트 .env를 TOSS(TOSS/backend)와 공유하며,
# 값이 없으면 TossRealtimeManager가 조용히 비활성 상태로 남는다(app/services/realtime.py).
TOSS_API_BASE_URL = os.getenv("TOSS_API_BASE_URL", "https://openapi.tossinvest.com")
TOSS_CLIENT_ID = os.getenv("TOSS_CLIENT_ID")
TOSS_CLIENT_SECRET = os.getenv("TOSS_CLIENT_SECRET")

# 공유 API 키(선택). 설정하면 /api/* 요청에 X-API-Key 헤더를, /ws/realtime 연결에
# ?api_key= 쿼리파라미터를 요구한다. 미설정(기본값)이면 인증이 꺼진 채로(기존과 동일)
# 동작한다 — 로컬 개발·데스크톱 앱은 그대로 두고, 터널/클라우드로 노출할 때만 켠다.
API_KEY = os.getenv("API_KEY") or None

# How many pages of daily prices to pull per collection run (60 rows/page).
PRICE_PAGES = int(os.getenv("PRICE_PAGES", "1"))
# The trend (trading flow) endpoint ignores the page param and always returns
# the ~20 most recent rows, so pagination is fixed at a single request.
TRADING_FLOW_PAGES = int(os.getenv("TRADING_FLOW_PAGES", "1"))

# 네이버 검색 API(뉴스) 자격증명. 없으면 뉴스 수집을 비활성화한다(그레이스풀).
NAVER_CLIENT_ID = os.getenv("NAVER_CLIENT_ID")
NAVER_CLIENT_SECRET = os.getenv("NAVER_CLIENT_SECRET")
# 종목당 수집·조회할 뉴스 최대 건수.
NEWS_DISPLAY = int(os.getenv("NEWS_DISPLAY", "10"))


def naver_search_enabled() -> bool:
    """네이버 검색 API 키가 모두 설정되어 있으면 True."""
    return bool(NAVER_CLIENT_ID and NAVER_CLIENT_SECRET)


# 스케줄러: 장중 N분마다 정기 수집(일별 시세·수급·펀더멘털) + 평일 15:40 KST 마감 수집.
SCHEDULER_ENABLED = os.getenv("SCHEDULER_ENABLED", "true").lower() == "true"
COLLECT_INTERVAL_MINUTES = int(os.getenv("COLLECT_INTERVAL_MINUTES", "10"))
# 분봉 전용 수집 간격(분). 일별 데이터와 갱신 주기가 달라 별도로 분리한다.
INTRADAY_COLLECT_INTERVAL_MINUTES = int(os.getenv("INTRADAY_COLLECT_INTERVAL_MINUTES", "1"))
# 전체 수집 병렬도(종목 단위 동시 수집 스레드 수). 수집 시간 단축용.
# 과도하면 네이버 API 제한에 걸릴 수 있어 기본 5로 제한.
COLLECT_CONCURRENCY = int(os.getenv("COLLECT_CONCURRENCY", "5"))

# 발굴(스캐너) 지표 재수집 가드: 장중에는 이 시간 이내 수집분을 최신으로 본다.
SCANNER_COLLECT_TTL_HOURS = int(os.getenv("SCANNER_COLLECT_TTL_HOURS", "6"))

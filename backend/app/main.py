"""K-Growth Insights — FastAPI application entrypoint."""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import CORS_ORIGINS
from app.database import init_db
from app.routers import (
    alerts, data, etfs, market, news, realtime, scanner, settings, simulation,
)
from app.security import CsrfGuardMiddleware, HostGuardMiddleware, require_api_key
from app.services import api_keys, app_settings, catalog, scheduler, stocks_sync
from app.services.realtime import realtime_manager

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    try:
        # 키워드 순서 문제로 잘못 저장된 우주항공 섹터를 바로잡는다(멱등).
        catalog.fix_misclassified_sectors()
    except Exception as exc:  # noqa: BLE001 - 보정 실패가 기동을 막지 않게
        logger.warning("sector correction skipped: %s", exc)
    # 저장된 API 키를 런타임에 적용(네이버 검색 등).
    api_keys.load_to_runtime()
    # 저장된 스케줄러 설정(분봉 수집 주기 등)을 런타임에 적용.
    app_settings.load_to_runtime()
    try:
        # 추적 종목이 하나도 없을 때(최초 실행)만 stocks.json으로 시딩한다.
        # 매번 동기화하면 사용자가 삭제한 종목이 재시작 때 되살아난다.
        stocks_sync.seed_stocks_if_empty()
    except Exception as exc:  # noqa: BLE001 - never block startup on seeding
        logger.warning("stock seeding skipped: %s", exc)
    # 자동 수집 스케줄러 기동(장중 N분 + 평일 15:40 KST 마감).
    scheduler.start()
    # 토스 실시간 시세 매니저 기동(자격증명 없으면 조용히 비활성).
    realtime_manager.start()
    # 이 앱은 켤 때만 백엔드가 떠 있어, 꺼져 있던 동안 놓친 수집을 백그라운드로 채운다.
    # 실시간 매니저 뒤에 둬야 보충이 끝났을 때 기준가 재계산을 깨울 수 있다.
    scheduler.run_startup_catch_up()
    try:
        yield
    finally:
        scheduler.shutdown()
        await realtime_manager.stop()


app = FastAPI(
    title="K-Growth Insights",
    description="Korean growth-sector ETF/stock analytics powered by the Naver mobile API",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
# 나중에 추가한 미들웨어가 바깥쪽이다. 실행 순서: Host 검증 → CSRF 헤더 검사 → CORS.
# CSRF 검사는 OPTIONS(프리플라이트)를 건드리지 않으므로 CORS 프리플라이트 응답은 그대로 나간다.
app.add_middleware(CsrfGuardMiddleware)
app.add_middleware(HostGuardMiddleware)

_auth = [Depends(require_api_key)]
app.include_router(alerts.router, dependencies=_auth)
app.include_router(data.router, dependencies=_auth)
app.include_router(etfs.router, dependencies=_auth)
app.include_router(market.router, dependencies=_auth)
app.include_router(settings.router, dependencies=_auth)
app.include_router(news.router, dependencies=_auth)
app.include_router(scanner.router, dependencies=_auth)
app.include_router(simulation.router, dependencies=_auth)
app.include_router(realtime.router)


@app.get("/api/health")
def health():
    return {"status": "ok", "app": "K-Growth Insights"}

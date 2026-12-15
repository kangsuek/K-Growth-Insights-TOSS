"""종목 발굴(Screening) 엔드포인트 — stock_catalog 기반 검색·테마·추천·수집."""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Query

from app.services import scanner

router = APIRouter(prefix="/api/scanner", tags=["scanner"])


@router.get("")
def search_scanner(
    q: Optional[str] = Query(None),
    type: str = Query("ETF"),
    market: Optional[str] = Query(None),
    sector: Optional[str] = Query(None),
    min_weekly_return: Optional[float] = Query(None),
    max_weekly_return: Optional[float] = Query(None),
    min_monthly_return: Optional[float] = Query(None),
    max_monthly_return: Optional[float] = Query(None),
    min_ytd_return: Optional[float] = Query(None),
    max_ytd_return: Optional[float] = Query(None),
    # 상승(+)만 보기 토글. 0(보합)·미수집은 제외된다.
    daily_change_positive: Optional[bool] = Query(None),
    weekly_return_positive: Optional[bool] = Query(None),
    monthly_return_positive: Optional[bool] = Query(None),
    ytd_return_positive: Optional[bool] = Query(None),
    foreign_net_positive: Optional[bool] = Query(None),
    institutional_net_positive: Optional[bool] = Query(None),
    # 연초 이후 추세가 꾸준했는지(R²·최대낙폭·월승률·20일선 유지). 임계값은
    # services/scanner.SUSTAINED_UPTREND 한 곳에 있다.
    sustained_uptrend: Optional[bool] = Query(None),
    # 전일 대비 MACD 골든/데드크로스 또는 RSI 과매수·과매도 진입이 있었던 종목만.
    signal_alert: Optional[bool] = Query(None),
    # 당일 분봉 기준 꾸준히 오르는 종목만. 임계값은 services/scanner.INTRADAY_UPTREND.
    intraday_uptrend: Optional[bool] = Query(None),
    # 레버리지·인버스·롱숏 상품 제외. 기준은 services/scanner.LEVERAGED_* 한 곳에 있다.
    exclude_leveraged: Optional[bool] = Query(None),
    sort_by: str = Query("weekly_return"),
    sort_dir: str = Query("desc"),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=50),
):
    return scanner.search({
        "q": q, "type": type, "market": market, "sector": sector,
        "min_weekly_return": min_weekly_return, "max_weekly_return": max_weekly_return,
        "min_monthly_return": min_monthly_return, "max_monthly_return": max_monthly_return,
        "min_ytd_return": min_ytd_return, "max_ytd_return": max_ytd_return,
        "daily_change_positive": daily_change_positive,
        "weekly_return_positive": weekly_return_positive,
        "monthly_return_positive": monthly_return_positive,
        "ytd_return_positive": ytd_return_positive,
        "foreign_net_positive": foreign_net_positive,
        "institutional_net_positive": institutional_net_positive,
        "sustained_uptrend": sustained_uptrend,
        "signal_alert": signal_alert,
        "intraday_uptrend": intraday_uptrend,
        "exclude_leveraged": exclude_leveraged,
        "sort_by": sort_by, "sort_dir": sort_dir, "page": page, "page_size": page_size,
    })


@router.get("/themes")
def get_themes():
    return scanner.themes()


@router.get("/recommendations")
def get_recommendations(limit: int = Query(5, ge=1, le=10)):
    return scanner.recommendations(limit=limit)


@router.get("/freshness")
def get_freshness():
    """발굴 지표 최신 여부. 화면은 이 값으로 수집을 '권할' 뿐 자동으로 시작하지 않는다
    (예전엔 화면 진입만으로 약 800종목 딥수집이 자동 시작됐다)."""
    return scanner.check_freshness()


@router.get("/collect-progress")
def get_collect_progress():
    return scanner.get_progress()


@router.post("/collect-data")
def collect_data(
    background_tasks: BackgroundTasks,
    force: bool = Query(False, description="freshness 가드를 무시하고 강제 재수집"),
    mode: str = Query("full", pattern="^(full|intraday)$",
                      description="full=딥수집, intraday=금일 추세(분봉)만 수집"),
):
    """카탈로그 지표 수집을 백그라운드로 시작. 진행률은 /collect-progress 폴링.

    force=false이고 이미 최신이면 수집하지 않고 fresh를 반환한다. 프론트는 진행률
    배너 대신 "이미 최신입니다" 안내로 재수집 여부를 확인한다.

    단, 최신이어도 지표를 한 번도 못 받은 종목이 있으면 그 종목만 보강 수집한다.
    종목목록수집이 새로 넣은 종목이 fresh 판정에 가려 영영 비어 있던 문제를 막는다.
    """
    if scanner.get_progress().get("status") == "in_progress":
        return {"message": "이미 데이터 수집이 진행 중입니다", "status": "already_running"}
    if mode == "intraday":
        # 장중 흐름은 분 단위로 바뀌어 freshness 가드 없이 매번 새로 받는다.
        if not scanner.try_start("intraday"):
            return {"message": "이미 데이터 수집이 진행 중입니다", "status": "already_running"}
        background_tasks.add_task(scanner.collect_intraday_trend)
        return {"message": "금일 추세(분봉) 수집이 시작되었습니다", "status": "started", "mode": "intraday"}
    if not force:
        freshness = scanner.check_freshness()
        if freshness["fresh"]:
            missing = freshness["missing"]
            if not missing:
                return {
                    "message": "이미 최신 데이터입니다",
                    "status": "fresh",
                    "skipped": True,
                    "last_updated": freshness["last_updated"],
                }
            if not scanner.try_start("full"):
                return {"message": "이미 데이터 수집이 진행 중입니다", "status": "already_running"}
            background_tasks.add_task(scanner.collect_catalog_data, only_missing=True)
            return {
                "message": f"미수집 {missing:,}개 종목의 지표를 수집합니다",
                "status": "started",
                "only_missing": True,
                "missing": missing,
            }
    if not scanner.try_start("full"):
        return {"message": "이미 데이터 수집이 진행 중입니다", "status": "already_running"}
    background_tasks.add_task(scanner.collect_catalog_data)
    return {"message": "카탈로그 데이터 수집이 시작되었습니다", "status": "started"}


@router.post("/cancel-collect")
def cancel_collect():
    scanner.cancel_collect()
    return {"message": "수집 취소 요청됨", "status": "cancelling"}

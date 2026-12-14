"""Phase 5(비교) 테스트: 정규화 가격·통계·상관관계."""
from datetime import date, timedelta

from fastapi.testclient import TestClient

from app.database import get_connection
from app.main import app
from app.services import comparison
from tests.conftest import seed_stock

client = TestClient(app)


def _insert_prices(conn, ticker, rows):
    """(날짜, 종가) 목록을 prices에 넣는다."""
    for day, close in rows:
        conn.execute(
            """INSERT INTO prices (ticker, date, open_price, high_price,
               low_price, close_price, volume, change_pct)
               VALUES (?, ?, ?, ?, ?, ?, 1000, 0)""",
            (ticker, day, close, close, close, close),
        )


def _seed_prices(ticker, closes, start_day=1):
    """2026년 7월 고정 날짜로 시드. 조회 구간을 명시하는 테스트용."""
    with get_connection() as conn:
        _insert_prices(conn, ticker, [
            (f"2026-07-{start_day + i:02d}", c) for i, c in enumerate(closes)
        ])


def _seed_recent_prices(ticker, closes):
    """오늘부터 거슬러 올라가며 시드(closes는 오래된→최신).

    조회 구간을 생략하면 기본이 '최근 30일'이라, 고정 날짜로 시드하면 그 구간을
    벗어나는 날부터 테스트가 깨진다. 오늘 기준으로 넣어 날짜와 무관하게 만든다.
    """
    today = date.today()
    with get_connection() as conn:
        _insert_prices(conn, ticker, [
            ((today - timedelta(days=i)).isoformat(), c)
            for i, c in enumerate(reversed(closes))
        ])


def test_compare_normalizes_and_stats():
    seed_stock("005930", "삼성전자", "STOCK")
    seed_stock("000660", "SK하이닉스", "STOCK")
    _seed_prices("005930", [100, 110, 120])
    _seed_prices("000660", [200, 210, 220])
    body = comparison.compare(["005930", "000660"], "2026-07-01", "2026-07-31")
    # 정규화: 시작 100
    assert body["normalized_prices"]["data"]["005930"][0] == 100.0
    assert body["normalized_prices"]["data"]["005930"][-1] == 120.0  # 100→120
    # 통계 period_return
    assert body["statistics"]["005930"]["period_return"] == 20.0
    # 상관관계 대각선 1.0
    idx = body["correlation_matrix"]["tickers"].index("005930")
    assert body["correlation_matrix"]["matrix"][idx][idx] == 1.0


def test_compare_uses_full_calendar_range_beyond_400_rows():
    """get_prices(days=400)는 최근 400개 행(거래일)만 반환해 긴 보유 이력에서
    요청한 시작일이 조용히 잘렸다(52주 최저가 버그와 동일 패턴) — 캘린더 범위
    전체(get_prices_range)가 나와야 한다."""
    seed_stock("005930", "삼성전자", "STOCK")
    closes = list(range(100, 520))  # 420일치(400행 제한보다 많음)
    _seed_recent_prices("005930", closes)
    start = (date.today() - timedelta(days=419)).isoformat()
    end = date.today().isoformat()

    body = comparison.compare(["005930"], start, end)

    assert body["normalized_prices"]["dates"][0] == start
    assert len(body["normalized_prices"]["dates"]) == 420


def test_compare_endpoint_requires_two():
    seed_stock("005930", "삼성전자", "STOCK")
    r = client.get("/api/etfs/compare", params={"tickers": "005930"})
    assert r.status_code == 400


def test_compare_endpoint_shape():
    """조회 구간을 생략하면 기본 구간(최근 30일)으로 계산한다."""
    seed_stock("005930", "삼성전자", "STOCK")
    seed_stock("000660", "SK하이닉스", "STOCK")
    _seed_recent_prices("005930", [100, 101, 102])
    _seed_recent_prices("000660", [200, 202, 204])
    body = client.get("/api/etfs/compare", params={"tickers": "005930,000660"}).json()
    assert "normalized_prices" in body and "statistics" in body
    assert "correlation_matrix" in body
    assert set(body["statistics"]) == {"005930", "000660"}
    assert body["statistics"]["005930"]["period_return"] == 2.0  # 100 → 102


def test_annualized_is_none_for_short_period():
    """3개월 미만 표본이면 연환산·샤프를 계산하지 않는다(화면은 'N/A (3개월 미만)').

    회귀 방지: 짧은 표본에서 연환산이 극단값으로 증폭돼(20거래일 +39% → +8043%)
    화면 안내('3개월 이상 데이터만 연환산 표시')와 어긋났다.
    """
    seed_stock("005930", "삼성전자", "STOCK")
    seed_stock("000660", "SK하이닉스", "STOCK")
    # 20거래일(3개월 미만)
    _seed_prices("005930", [100 + i for i in range(20)])
    _seed_prices("000660", [200 + i for i in range(20)])

    body = comparison.compare(["005930", "000660"], "2026-07-01", "2026-07-31")
    s = body["statistics"]["005930"]

    assert s["data_points"] == 20
    assert s["annualized_return"] is None, "3개월 미만인데 연환산이 계산됐다"
    assert s["sharpe_ratio"] is None, "연환산이 없는데 샤프가 계산됐다"
    # 기간 수익률·변동성·최대낙폭은 짧은 표본에서도 그대로 제공한다
    assert s["period_return"] == round((119 / 100 - 1) * 100, 2)
    assert s["volatility"] is not None
    assert s["max_drawdown"] == 0.0  # 단조 상승이라 낙폭 없음


def test_annualized_present_for_long_period():
    """3개월(63거래일) 이상이면 연환산·샤프를 제공한다."""
    seed_stock("005930", "삼성전자", "STOCK")
    seed_stock("000660", "SK하이닉스", "STOCK")
    # 70거래일 — 날짜가 7월을 넘어가도 되도록 넉넉한 범위로 조회한다
    with get_connection() as conn:
        for t, base in (("005930", 100), ("000660", 200)):
            for i in range(70):
                d = f"2026-{4 + i // 30:02d}-{(i % 30) + 1:02d}"
                conn.execute(
                    """INSERT INTO prices (ticker, date, open_price, high_price,
                       low_price, close_price, volume, change_pct)
                       VALUES (?, ?, ?, ?, ?, ?, 1000, 0)""",
                    (t, d, base + i, base + i, base + i, base + i),
                )

    body = comparison.compare(["005930", "000660"], "2026-04-01", "2026-07-31")
    s = body["statistics"]["005930"]

    assert s["data_points"] >= comparison.MIN_POINTS_FOR_ANNUALIZED
    assert s["annualized_return"] is not None
    assert s["sharpe_ratio"] is not None


def test_short_history_ticker_does_not_truncate_others():
    """최근 상장 종목이 섞여도 다른 종목의 통계는 자기 기간 전체로 계산한다.

    회귀 방지: 전 종목 공통 날짜(교집합)로 통계를 내서, 이력이 짧은 종목 하나 때문에
    계산 시작일이 잘려 6개월·YTD·1년 비교 결과가 모두 같아졌다.
    """
    seed_stock("005930", "삼성전자", "STOCK")
    seed_stock("0225V0", "신규 ETF", "ETF")
    _seed_prices("005930", [100, 110, 120, 130, 150])        # 07-01 ~ 07-05
    _seed_prices("0225V0", [50, 55, 60], start_day=3)          # 07-03 ~ 07-05

    body = comparison.compare(["005930", "0225V0"], "2026-07-01", "2026-07-31")
    long_s, short_s = body["statistics"]["005930"], body["statistics"]["0225V0"]

    assert long_s["period_return"] == 50.0                      # 100 → 150 (잘리지 않음)
    assert long_s["start_date"] == "2026-07-01"
    assert short_s["period_return"] == 20.0                     # 50 → 60
    assert short_s["start_date"] == "2026-07-03"
    assert short_s["end_date"] == "2026-07-05"

    # 정규화 차트: 날짜 합집합 축, 데이터 없는 날은 None, 각자 첫 거래일 = 100
    norm = body["normalized_prices"]
    assert norm["dates"][0] == "2026-07-01" and len(norm["dates"]) == 5
    assert norm["data"]["0225V0"][:2] == [None, None]
    assert norm["data"]["0225V0"][2] == 100.0
    # 마지막 정규화 값이 기간 수익률과 일치
    assert norm["data"]["005930"][-1] == 150.0


def test_correlation_uses_pairwise_common_dates():
    """상관관계는 종목 쌍마다 두 종목의 공통 날짜로 계산한다."""
    for t in ("005930", "000660", "0225V0"):
        seed_stock(t, t, "STOCK")
    _seed_prices("005930", [100, 110, 105, 120, 118, 125])
    _seed_prices("000660", [200, 220, 210, 240, 236, 250])  # 005930과 완전 동조
    _seed_prices("0225V0", [50, 40, 45], start_day=4)

    body = comparison.compare(["005930", "000660", "0225V0"], "2026-07-01", "2026-07-31")
    tickers = body["correlation_matrix"]["tickers"]
    m = body["correlation_matrix"]["matrix"]
    assert m[tickers.index("005930")][tickers.index("000660")] == 1.0


def test_period_return_base_is_last_close_on_or_before_start():
    """기간 수익률 기준은 '시작일(포함) 이하 가장 최근 종가'다(종목 발굴·네이버 방식).

    회귀 방지: 시작일 이후 첫 종가를 기준으로 삼아 첫 거래일 하루의 움직임이 빠졌다
    (TIGER 코리아휴머노이드로봇산업 11/14~12/14: 종목 발굴 +33.69% vs 비교 +37.28%).
    """
    seed_stock("005930", "삼성전자", "STOCK")
    seed_stock("000660", "SK하이닉스", "STOCK")
    # 07-03(금)까지 거래, 07-04·05 주말, 07-06(월)부터 다시 거래
    with get_connection() as conn:
        _insert_prices(conn, "005930", [
            ("2026-07-02", 90), ("2026-07-03", 100), ("2026-07-06", 110), ("2026-07-07", 120)])
        _insert_prices(conn, "000660", [
            ("2026-07-03", 200), ("2026-07-06", 210), ("2026-07-07", 220)])

    # 시작일이 휴장일(토) → 직전 거래일(07-03) 종가가 기준
    body = comparison.compare(["005930", "000660"], "2026-07-04", "2026-07-07")
    s = body["statistics"]["005930"]
    assert s["period_return"] == 20.0                  # 100 → 120 (첫날 +10% 포함)
    assert s["start_date"] == "2026-07-03"
    assert s["data_points"] == 3
    norm = body["normalized_prices"]
    assert norm["dates"][0] == "2026-07-03"
    assert norm["data"]["005930"][0] == 100.0 and norm["data"]["005930"][-1] == 120.0

    # 시작일이 거래일이면 그날 종가가 기준(그 이전 날로 더 거슬러 가지 않는다)
    body = comparison.compare(["005930", "000660"], "2026-07-03", "2026-07-07")
    assert body["statistics"]["005930"]["period_return"] == 20.0
    assert body["statistics"]["005930"]["start_date"] == "2026-07-03"


def test_ticker_with_no_prices_in_range_stays_excluded():
    """기간 안에 시세가 없으면 시작일 이전 종가가 있어도 제외한다(기준 행만으로 살리지 않음)."""
    seed_stock("005930", "삼성전자", "STOCK")
    seed_stock("000660", "SK하이닉스", "STOCK")
    _seed_prices("005930", [100, 110, 120], start_day=10)     # 07-10 ~ 07-12
    _seed_prices("000660", [200], start_day=1)                # 07-01 하루뿐

    body = comparison.compare(["005930", "000660"], "2026-07-10", "2026-07-31")

    assert body["excluded_tickers"] == ["000660"]
    assert set(body["statistics"]) == {"005930"}

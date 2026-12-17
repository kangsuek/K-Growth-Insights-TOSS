import { useState, useMemo, useRef, useCallback, useEffect } from 'react'
import { useParams, useNavigate, Link } from 'react-router-dom'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { format } from 'date-fns'
import { etfApi, newsApi, settingsApi } from '../services/api'
import { useSettings } from '../contexts/SettingsContext'
import { useToast } from '../contexts/ToastContext'
import { useRealtimeMarket } from '../hooks/useRealtimeMarket'
import PageHeader from '../components/common/PageHeader'
import Spinner from '../components/common/Spinner'
import ErrorFallback from '../components/common/ErrorFallback'
import ErrorBoundary from '../components/common/ErrorBoundary'
import DateRangeSelector from '../components/charts/DateRangeSelector'
import PriceTable from '../components/etf/PriceTable'
import NewsTimeline from '../components/news/NewsTimeline'
import ETFHeader from '../components/etf/ETFHeader'
import ETFCharts from '../components/etf/ETFCharts'
import InsightSummary from '../components/etf/InsightSummary'
import StrategySummary from '../components/etf/StrategySummary'
import IntradayChart from '../components/charts/IntradayChart'
import { formatPrice, formatNumber, formatPercent, getPriceChangeColor } from '../utils/format'
import { CACHE_STALE_TIME_STATIC, CACHE_STALE_TIME_FAST, CACHE_STALE_TIME_SLOW } from '../constants'
import { calculateDateRange } from '../utils/dateRange'
import { nowKstMinuteIso, todayKst, isLiveToday, mergeLiveDailyCandle, regularLast } from '../utils/realtime'
import SessionBadge from '../components/common/SessionBadge'
import { calculateRSI, calculateMACD, calculateSupportResistance } from '../utils/technicalIndicators'

/**
 * 설정값의 날짜 범위 형식을 DateRangeSelector 형식으로 변환
 * '7D' -> '7d', '1M' -> '1m', '3M' -> '3m'
 */
function convertDateRangeFormat(settingRange) {
  const mapping = {
    '7D': '7d',
    '1M': '1m',
    '3M': '3m',
  }
  return mapping[settingRange] || '7d'
}

// 대시보드와 동일하게, 주기 반복되는 알림이라 성공은 짧게·실패는 오래 띄운다.
const AUTO_REFRESH_TOAST_MS = 1500
const AUTO_REFRESH_ERROR_TOAST_MS = 5000

// RSI/MACD 워밍업 기간(캘린더일). 대시보드·종목발굴 신호 계산
// (SIGNAL_LOOKBACK_DAYS=250 거래일, backend/app/routers/etfs.py)과 비슷한 깊이로 맞춰
// 같은 종목·같은 날짜인데 화면마다 RSI/MACD 값이 갈리는 걸 줄인다.
const RSI_MACD_WARMUP_DAYS = 365

// 상세 페이지 자동 갱신이 다시 읽는 쿼리들. 모두 DB만 읽어 네이버 API를 호출하지
// 않으므로(분봉의 auto_collect는 데이터가 없을 때만 수집 트리거) 주기 실행에 안전하다.
const DETAIL_AUTO_REFRESH_QUERY_KEYS = [
  'etf', 'prices', 'prices-extended', 'tradingFlow', 'insights', 'news', 'fundamentals', 'intraday',
]

/**
 * 상세 페이지 자동 갱신: 수집 없이 화면 데이터만 다시 읽고 결과를 알린다.
 * (Dashboard.autoRefreshDashboard와 동일한 패턴)
 *
 * @returns {Promise<boolean>} 성공 여부
 */
async function autoRefreshDetail(queryClient, toast, keys, ticker) {
  try {
    const opts = { throwOnError: true }
    for (const key of keys) {
      // 티커까지 지정해 현재 페이지의 쿼리만 재요청한다 — 접두사만 넘기면 이전에
      // 방문했다 삭제된 다른 종목의 죽은 캐시까지 걸려 엉뚱한 페이지에 실패가 뜬다.
      await queryClient.refetchQueries({ queryKey: [key, ticker] }, opts)
    }
    toast.success('데이터가 새로고침 되었습니다.', AUTO_REFRESH_TOAST_MS)
    return true
  } catch (error) {
    console.error('Detail auto refetch failed:', error)
    toast.error(`자동 갱신 실패: ${error.message}`, AUTO_REFRESH_ERROR_TOAST_MS)
    return false
  }
}

/**
 * ETFDetail 페이지
 * ETF 상세 정보, 차트, 뉴스를 통합한 완전한 Detail 페이지
 */
export default function ETFDetail() {
  const { ticker } = useParams()
  const navigate = useNavigate()
  const { settings } = useSettings()
  const toast = useToast()
  const queryClient = useQueryClient()
  const { quotes } = useRealtimeMarket()

  // 종목관리에 등록된 종목 목록 (구성종목 클릭 시 등록 여부 판단에 사용)
  const { data: registeredStocks } = useQuery({
    queryKey: ['settings-stocks'],
    queryFn: async () => {
      const response = await settingsApi.getStocks()
      return response.data
    },
    staleTime: CACHE_STALE_TIME_STATIC,
  })
  const registeredTickers = useMemo(
    () => new Set((registeredStocks || []).map((s) => s.ticker)),
    [registeredStocks]
  )
  
  // 설정에서 기본 날짜 범위 가져오기 (변환 필요: '7D' -> '7d')
  const defaultRangeFromSettings = useMemo(
    () => convertDateRangeFormat(settings.defaultDateRange),
    [settings.defaultDateRange]
  )

  // 사용자가 수동으로 날짜 범위를 변경했는지 추적
  const userModifiedRef = useRef(false)

  // 초기 날짜 범위 즉시 계산 (API 호출 지연 방지)
  const initialDateRange = useMemo(
    () => calculateDateRange(defaultRangeFromSettings),
    [defaultRangeFromSettings]
  )

  const [dateRange, setDateRange] = useState(initialDateRange)

  // 가격 테이블 접힘 상태 (기본: 접힘)
  const [isTableExpanded, setIsTableExpanded] = useState(false)

  // 기술지표 토글 상태 (기본: 켜짐)
  const [showRSI, setShowRSI] = useState(true)
  const [showMACD, setShowMACD] = useState(true)

  // 설정 변경 시 날짜 범위 반영 (사용자가 수동으로 변경하지 않은 경우)
  useEffect(() => {
    const newRange = convertDateRangeFormat(settings.defaultDateRange)
    // 사용자가 수동으로 변경하지 않은 경우에만 설정값으로 업데이트
    if (!userModifiedRef.current && dateRange.range !== newRange) {
      const calculatedRange = calculateDateRange(newRange)
      setDateRange(calculatedRange)
    }
  }, [settings.defaultDateRange, dateRange.range])

  // 차트 스크롤 동기화를 위한 refs
  const priceChartScrollRef = useRef(null)
  const tradingFlowChartScrollRef = useRef(null)
  const isScrollingSyncRef = useRef(false) // 무한 루프 방지 플래그

  // 인사이트 period 계산
  const insightsPeriod = useMemo(() => {
    if (dateRange.range === '7d') return '1w'
    if (dateRange.range === '1m') return '1m'
    if (dateRange.range === '3m') return '3m'
    return '1m'
  }, [dateRange.range])

  // useQueries로 모든 API 병렬 호출 (성능 개선)
  const queries = useQueries({
    queries: [
      // 1순위: 기본 정보 (즉시 표시)
      {
        queryKey: ['etf', ticker],
        queryFn: async () => {
          const response = await etfApi.getDetail(ticker)
          return response.data
        },
        staleTime: CACHE_STALE_TIME_STATIC,
      },
      // 1순위: 가격 데이터 (차트 필수)
      {
        queryKey: ['prices', ticker, dateRange.startDate, dateRange.endDate],
        queryFn: async () => {
          const response = await etfApi.getPrices(ticker, {
            startDate: dateRange.startDate,
            endDate: dateRange.endDate
          })
          return response.data
        },
        staleTime: CACHE_STALE_TIME_FAST, // 30초
        refetchOnMount: true, // 컴포넌트 마운트 시 stale이면 갱신
        retry: 1,
        retryDelay: 1000,
      },
      // 1순위: 매매동향 데이터 (차트 필수)
      {
        queryKey: ['tradingFlow', ticker, dateRange.startDate, dateRange.endDate],
        queryFn: async () => {
          const response = await etfApi.getTradingFlow(ticker, {
            startDate: dateRange.startDate,
            endDate: dateRange.endDate
          })
          return response.data
        },
        staleTime: CACHE_STALE_TIME_FAST, // 30초
        refetchOnMount: true, // 컴포넌트 마운트 시 stale이면 갱신
        retry: 1,
        retryDelay: 1000,
      },
      // 2순위: 인사이트
      {
        queryKey: ['insights', ticker, insightsPeriod],
        queryFn: async () => {
          const response = await etfApi.getInsights(ticker, insightsPeriod)
          return response.data
        },
        staleTime: CACHE_STALE_TIME_SLOW,
        retry: 1,
      },
      // 3순위: 뉴스
      {
        queryKey: ['news', ticker, 10],
        queryFn: async () => {
          const response = await newsApi.getByTicker(ticker, { days: 7, limit: 10, analyze: true })
          return response.data
        },
        staleTime: 5 * 60 * 1000, // 5분
        retry: 1,
      },
      // 3순위: 펀더멘털 (ETF: 구성종목 상위 10개)
      {
        queryKey: ['fundamentals', ticker],
        queryFn: async () => {
          const response = await etfApi.getFundamentals(ticker)
          return response.data
        },
        staleTime: CACHE_STALE_TIME_SLOW,
        retry: 1,
      },
    ],
  })

  // 쿼리 결과 분리 (분봉 제외 6개 - 분봉은 페이지 표시 후 별도 요청)
  const [
    { data: etf, isLoading: etfLoading, error: etfError },
    { data: pricesData, isLoading: pricesLoading, isFetching: pricesFetching, error: pricesError, refetch: refetchPrices },
    { data: tradingFlowData, isLoading: tradingFlowLoading, isFetching: tradingFlowFetching, error: tradingFlowError, refetch: refetchTradingFlow },
    { data: insightsData, isLoading: insightsLoading, error: insightsError },
    { data: newsData, isLoading: newsLoading, error: newsError },
    { data: fundamentalsData },
  ] = queries

  // 장중 여부 판단 (09:00~15:40, 평일) - 분봉 자동 갱신 주기에 사용.
  // 백엔드 장 마감 기준(timeutil.MARKET_CLOSE=15:40)과 맞춘다.
  const [isMarketHours, setIsMarketHours] = useState(() => {
    const now = new Date()
    const day = now.getDay()
    const timeInMinutes = now.getHours() * 60 + now.getMinutes()
    return day >= 1 && day <= 5 && timeInMinutes >= 540 && timeInMinutes <= 940
  })
  // NXT 개장 전(평일 08:00~08:59) 여부 — 이 구간에도 분봉(개장 전 봉)을 갱신하고 진행 중인 막대를 그린다.
  const [isPreMarket, setIsPreMarket] = useState(() => {
    const now = new Date()
    const day = now.getDay()
    const timeInMinutes = now.getHours() * 60 + now.getMinutes()
    return day >= 1 && day <= 5 && timeInMinutes >= 480 && timeInMinutes < 540
  })
  // NXT 애프터(평일 15:41~20:00) 여부 — 장 마감 뒤에도 애프터 분봉을 갱신하고 진행 중인 막대를 그린다.
  const [isAfterMarket, setIsAfterMarket] = useState(() => {
    const now = new Date()
    const day = now.getDay()
    const timeInMinutes = now.getHours() * 60 + now.getMinutes()
    return day >= 1 && day <= 5 && timeInMinutes > 940 && timeInMinutes <= 1200
  })

  useEffect(() => {
    const checkMarketHours = () => {
      const now = new Date()
      const day = now.getDay()
      const timeInMinutes = now.getHours() * 60 + now.getMinutes()
      setIsMarketHours(day >= 1 && day <= 5 && timeInMinutes >= 540 && timeInMinutes <= 940)
      setIsPreMarket(day >= 1 && day <= 5 && timeInMinutes >= 480 && timeInMinutes < 540)
      setIsAfterMarket(day >= 1 && day <= 5 && timeInMinutes > 940 && timeInMinutes <= 1200)
    }
    const interval = setInterval(checkMarketHours, 60_000) // 1분마다 재확인
    return () => clearInterval(interval)
  }, [])

  // 분봉 강제 새로고침 플래그 (useQuery queryFn 내부에서 참조)
  const forceRefreshRef = useRef(false)

  // 분봉 보기 모드: false=막대 10px 고정+가로 스크롤, true=한 화면에 맞춤
  const [intradayFit, setIntradayFit] = useState(false)

  // 분봉: 상세 페이지가 보인 뒤에만 요청 (초기 로딩 지연 방지)
  const {
    data: intradayData,
    isLoading: intradayLoading,
    isFetching: intradayFetching,
    error: intradayError,
    refetch: refetchIntraday,
  } = useQuery({
    queryKey: ['intraday', ticker],
    queryFn: async () => {
      const isForce = forceRefreshRef.current
      forceRefreshRef.current = false
      const response = await etfApi.getIntraday(ticker, {
        autoCollect: true,
        forceRefresh: isForce,
      })
      return response.data
    },
    enabled: !!ticker && !!etf,
    staleTime: isMarketHours || isPreMarket || isAfterMarket ? 10 * 1000 : CACHE_STALE_TIME_FAST, // 장중·NXT: 10초, 장외: 30초
    // 장중 주기 갱신은 아래 페이지 공통 자동 갱신 effect가 담당한다(중복 요청 방지).
    refetchInterval: (query) => {
      if (query.state.data?.background_collect_started) return 3000   // 수집 중: 3초 (장중/장외 무관)
      return false
    },
    refetchOnMount: true,
    retry: 1,
    retryDelay: 1000,
  })

  // 분봉 새로고침 버튼 핸들러 (캐시 무시 + 재수집 트리거)
  const handleIntradayRefresh = useCallback(() => {
    forceRefreshRef.current = true
    refetchIntraday()
  }, [refetchIntraday])

  // 상세 페이지 자동 갱신: 설정한 주기마다 화면 데이터만 다시 읽고 토스트로 알린다.
  // 분봉은 장중·NXT 개장 전/애프터에만 의미가 있어 그 밖에는 갱신 대상에서 뺀다.
  useEffect(() => {
    const keys = isMarketHours || isPreMarket || isAfterMarket
      ? DETAIL_AUTO_REFRESH_QUERY_KEYS
      : DETAIL_AUTO_REFRESH_QUERY_KEYS.filter((key) => key !== 'intraday')
    const interval = setInterval(() => {
      autoRefreshDetail(queryClient, toast, keys, ticker)
    }, settings.autoRefresh.interval)
    return () => clearInterval(interval)
  }, [settings.autoRefresh.interval, isMarketHours, isPreMarket, isAfterMarket, queryClient, toast, ticker])

  // 새로고침 아이콘 회전 조건: 요청 중이거나 백그라운드 수집이 진행 중일 때.
  // 강제 새로고침 시 백엔드가 즉시 응답하고 수집은 백그라운드에서 계속되므로,
  // background_collect_started 플래그가 유지되는 동안(3초 폴링) 계속 회전시킨다.
  const intradayCollecting = intradayFetching || !!intradayData?.background_collect_started

  // 당일 체결이 아예 없는 종목(예: 유동성 낮은 ETF)은 백엔드가 직전 거래일 분봉으로
  // 폴백해서 돌려준다 — 데이터 자체는 정상이지만 "오늘의 가격 흐름"이라는 제목만
  // 보면 오늘 것으로 착각하기 쉬워, 반환된 date가 오늘과 다르면 안내를 띄운다.
  const isIntradayFallbackDay = !!(
    intradayData?.date && intradayData.date !== format(new Date(), 'yyyy-MM-dd')
  )

  // 전일 종가 (분봉 차트 기준선용)
  const previousClose = pricesData && pricesData.length >= 2 ? pricesData[1]?.close_price : null

  // 날짜 범위 변경 핸들러
  const handleDateRangeChange = (newRange) => {
    // 사용자가 수동으로 변경했음을 표시
    userModifiedRef.current = true
    setDateRange(newRange)
  }

  // 가격 차트 스크롤 핸들러 (투자자별 매매 동향 차트와 동기화)
  const handlePriceChartScroll = useCallback(() => {
    if (isScrollingSyncRef.current) return
    if (!priceChartScrollRef.current || !tradingFlowChartScrollRef.current) return

    isScrollingSyncRef.current = true
    tradingFlowChartScrollRef.current.scrollLeft = priceChartScrollRef.current.scrollLeft

    // 다음 프레임에서 플래그 해제
    requestAnimationFrame(() => {
      isScrollingSyncRef.current = false
    })
  }, [])

  // 투자자별 매매 동향 차트 스크롤 핸들러 (가격 차트와 동기화)
  const handleTradingFlowChartScroll = useCallback(() => {
    if (isScrollingSyncRef.current) return
    if (!priceChartScrollRef.current || !tradingFlowChartScrollRef.current) return

    isScrollingSyncRef.current = true
    priceChartScrollRef.current.scrollLeft = tradingFlowChartScrollRef.current.scrollLeft

    // 다음 프레임에서 플래그 해제
    requestAnimationFrame(() => {
      isScrollingSyncRef.current = false
    })
  }, [])


  // 기술지표용 확장 가격 데이터 (RSI_MACD_WARMUP_DAYS일 앞선 시작일)
  const extendedDateRange = useMemo(() => {
    if (!showRSI && !showMACD) return null
    const today = new Date()
    const startDate = new Date(dateRange.startDate)
    startDate.setDate(startDate.getDate() - RSI_MACD_WARMUP_DAYS)
    return {
      startDate: format(startDate, 'yyyy-MM-dd'),
      endDate: format(today, 'yyyy-MM-dd'),
    }
  }, [showRSI, showMACD, dateRange.startDate])

  const { data: extendedPricesData } = useQuery({
    queryKey: ['prices-extended', ticker, extendedDateRange?.startDate, extendedDateRange?.endDate],
    queryFn: async () => {
      const response = await etfApi.getPrices(ticker, {
        startDate: extendedDateRange.startDate,
        endDate: extendedDateRange.endDate,
      })
      return response.data
    },
    enabled: !!ticker && !!extendedDateRange,
    staleTime: CACHE_STALE_TIME_FAST,
    retry: 1,
  })

  // 확장 데이터에도 오늘 봉을 실시간 시세로 합쳐 RSI/MACD가 일봉 차트의 오늘 봉과 같은 값으로
  // 계산되게 한다. 확장 조회는 항상 오늘까지라 오늘 봉을 새로 붙여도 된다.
  const tickerQuote = quotes?.[ticker]
  const liveExtendedPricesData = useMemo(
    () => mergeLiveDailyCandle(extendedPricesData, tickerQuote, { allowAppend: true }),
    [extendedPricesData, tickerQuote]
  )

  // RSI/MACD 계산 (확장 데이터로 계산, 표시는 선택 기간으로 슬라이스해 가격 차트와 정렬)
  // 앞선 RSI_MACD_WARMUP_DAYS일(워밍업)은 지표 정확도를 위해 계산에만 쓰고 화면에는 노출하지 않는다.
  const inSelectedRange = useCallback(
    (d) => d.date >= dateRange.startDate && d.date <= dateRange.endDate,
    [dateRange.startDate, dateRange.endDate],
  )

  const rsiData = useMemo(() => {
    if (!showRSI || !liveExtendedPricesData || liveExtendedPricesData.length < 15) return []
    const ascending = [...liveExtendedPricesData].reverse()
    return calculateRSI(ascending, 14).filter(inSelectedRange)
  }, [showRSI, liveExtendedPricesData, inSelectedRange])

  const macdData = useMemo(() => {
    if (!showMACD || !liveExtendedPricesData || liveExtendedPricesData.length < 35) return []
    const ascending = [...liveExtendedPricesData].reverse()
    return calculateMACD(ascending, 12, 26, 9).filter(inSelectedRange)
  }, [showMACD, liveExtendedPricesData, inSelectedRange])

  // 지지선/저항선 계산 (pricesData는 내림차순)
  const supportResistanceData = useMemo(() => {
    return calculateSupportResistance(pricesData)
  }, [pricesData])

  // 최근 가격 정보 계산
  // API는 날짜 내림차순(최신이 첫 번째)으로 반환
  const latestPrice = useMemo(() => {
    if (!pricesData || pricesData.length === 0) return null
    return pricesData[0]
  }, [pricesData])

  // 토스 실시간 시세가 있으면 그 값으로 종가·등락률을 교체(1초 주기 갱신, ETFCard.jsx와 동일 패턴).
  const liveQuote = tickerQuote
  const hasLiveQuote = liveQuote?.last != null
  const effectivePrice = hasLiveQuote ? liveQuote.last : latestPrice?.close_price
  const liveDailyChangePct = hasLiveQuote && liveQuote.prev_close
    ? ((liveQuote.last - liveQuote.prev_close) / liveQuote.prev_close) * 100
    : null
  const dailyChangePct = liveDailyChangePct ?? latestPrice?.daily_change_pct

  // "오늘의 가격 흐름"(분봉) 차트의 진행 중인 분 막대를 라이브 시세로 추적한다.
  // 체결 틱 원본 대신 이미 1초마다 갱신되는 quotes.last를 그때그때 샘플링해
  // 이번 분의 O/H/L/C를 프론트에서 직접 누적한다(백엔드/훅 변경 불필요).
  // ticker도 함께 저장해두는 이유: 이 라우트는 React Router가 컴포넌트를 언마운트하지
  // 않고 재사용하므로(구성종목 링크로 다른 종목 이동 시) ref가 이전 종목 값을 들고 있을
  // 수 있다 — 종목이 바뀌면 새 분처럼 취급해 값을 리셋한다.
  const liveMinuteBarRef = useRef({ ticker: null, minute: null, open: null, high: null, low: null, close: null })

  // 분봉 등락률 기준가: 헤더(liveDailyChangePct)와 같은 KRX 기준가(prev_close)를 우선 쓴다.
  // 전일 raw 종가(pricesData[1])는 배당락 등으로 기준가와 달라 같은 시각의 등락률이
  // 헤더와 차트에서 어긋날 수 있어 폴백으로만 쓴다.
  // 단, 분봉이 직전 거래일로 폴백된 경우엔 오늘 기준가가 그 날짜와 맞지 않아 기존 값을 쓴다.
  const intradayBaseClose = !isIntradayFallbackDay && liveQuote?.prev_close != null
    ? liveQuote.prev_close
    : previousClose

  // 분봉 배열에 진행 중인 분 막대를 병합. 과거 분봉(네이버 수집)은 그대로 두고 마지막
  // 막대만 실시간 값으로 갱신/추가한다 — 장중 + 라이브 시세가 있을 때만 동작.
  // 누적도 같은 계산 안에서 한다: 예전처럼 effect에서 ref를 갱신하면 렌더가 끝난 뒤에야
  // 값이 바뀌어, 이 종목 가격이 다시 바뀔 때까지 차트 막대가 직전 가격에 멈춰 있었다.
  const mergedIntradayData = useMemo(() => {
    const base = intradayData?.data || []
    // 오늘 체결 시세일 때만, 그리고 분봉이 오늘 것일 때만 병합한다 — 직전 거래일 분봉으로
    // 폴백된 차트 끝에 오늘 막대가 붙거나, 전일 체결값이 오늘 막대로 섞이지 않게.
    if (!(isMarketHours || isPreMarket || isAfterMarket) || !isLiveToday(liveQuote) || isIntradayFallbackDay) return base

    // 구간마다 그 구간 체결가로만 막대를 만든다: 정규장(09:00~15:30)은 정규장 마지막 체결가(regular_last),
    // 개장 전(08:00~08:49)·애프터(15:31~20:00)는 그 구간 NXT 체결가(session 'pre'/'after'의 last).
    // 구간이 바뀌면 분도 바뀌어 막대가 새로 시작하므로 서로 다른 구간 가격이 한 막대에 섞이지 않는다.
    const minute = nowKstMinuteIso()
    const hhmm = minute.slice(11, 16)
    let price = null
    if (hhmm < '09:00') {
      if (liveQuote.session === 'pre' && hhmm >= '08:00' && hhmm < '08:50') price = liveQuote.last
    } else if (hhmm <= '15:30') {
      price = regularLast(liveQuote)
    } else if (liveQuote.session === 'after' && hhmm <= '20:00') {
      price = liveQuote.last
    }
    if (price == null) return base
    let bar = liveMinuteBarRef.current
    if (bar.ticker !== ticker || bar.minute !== minute) {
      bar = { ticker, minute, open: price, high: price, low: price, close: price }
    } else {
      bar = { ...bar, high: Math.max(bar.high, price), low: Math.min(bar.low, price), close: price }
    }
    liveMinuteBarRef.current = bar

    const changeAmount = intradayBaseClose != null ? Math.round((bar.close - intradayBaseClose) * 100) / 100 : undefined
    const changePct = intradayBaseClose ? Math.round(((bar.close - intradayBaseClose) / intradayBaseClose) * 100 * 100) / 100 : undefined

    const last = base[base.length - 1]
    if (last?.datetime === bar.minute) {
      const merged = {
        ...last,
        high_price: Math.max(last.high_price, bar.high),
        low_price: Math.min(last.low_price, bar.low),
        price: bar.close,
        ...(changeAmount !== undefined && { change_amount: changeAmount }),
        ...(changePct !== undefined && { change_pct: changePct }),
      }
      return [...base.slice(0, -1), merged]
    }

    return [
      ...base,
      {
        datetime: bar.minute,
        open_price: bar.open,
        high_price: bar.high,
        low_price: bar.low,
        price: bar.close,
        volume: null,
        change_amount: changeAmount,
        change_pct: changePct,
      },
    ]
  }, [intradayData?.data, isMarketHours, isPreMarket, isAfterMarket, liveQuote, isIntradayFallbackDay, intradayBaseClose, ticker])

  // 일봉 차트(캔들·RSI·MACD)용 시세: 오늘 봉을 실시간 시세로 갱신한다. 선택한 기간이
  // 오늘까지 포함할 때만 오늘 봉을 새로 붙인다(과거 기간 조회 중엔 끼어들지 않게).
  // 최신가 카드·전일 종가·인사이트·가격 테이블은 원본 pricesData(확정 배치)를 그대로 쓴다.
  const livePricesData = useMemo(
    () => mergeLiveDailyCandle(pricesData, liveQuote, {
      allowAppend: !dateRange.endDate || dateRange.endDate >= todayKst(),
    }),
    [pricesData, liveQuote, dateRange.endDate]
  )

  // 매입가 대비 수익률 계산 (실시간 시세가 있으면 그 값 기준으로 함께 갱신됨)
  const purchaseReturn = useMemo(() => {
    if (!etf?.purchase_price || !effectivePrice) return null
    return ((effectivePrice - etf.purchase_price) / etf.purchase_price) * 100
  }, [etf?.purchase_price, effectivePrice])

  // 평가 금액 계산 (종가 × 보유 수량)
  const evaluationAmount = useMemo(() => {
    // quantity가 0일 수도 있으므로 명시적으로 null/undefined 체크
    if (etf?.quantity == null || etf?.quantity === undefined || !effectivePrice) {
      return null
    }
    // 평가 금액 = 종가 × 보유 수량
    const amount = effectivePrice * etf.quantity
    return amount
  }, [etf?.quantity, effectivePrice])

  // 총 투자 금액 계산 (매입가 × 보유 수량)
  const totalInvestment = useMemo(() => {
    if (etf?.purchase_price == null || etf?.quantity == null || etf?.quantity === undefined) {
      return null
    }
    // 총 투자 금액 = 매입가 × 보유 수량
    const amount = etf.purchase_price * etf.quantity
    return amount
  }, [etf?.purchase_price, etf?.quantity])

  // 현재 손익 계산 (평가 금액 - 총 투자 금액)
  const currentProfitLoss = useMemo(() => {
    if (evaluationAmount == null || totalInvestment == null) {
      return null
    }
    // 현재 손익 = 평가 금액 - 총 투자 금액
    const profitLoss = evaluationAmount - totalInvestment
    return profitLoss
  }, [evaluationAmount, totalInvestment])

  if (etfLoading) {
    return (
      <div className="flex items-center justify-center min-h-[50vh]">
        <Spinner />
      </div>
    )
  }

  if (etfError) {
    return (
      <div className="animate-fadeIn">
        <PageHeader title="오류" subtitle="데이터를 불러올 수 없습니다" />
        <div className="card">
          <ErrorFallback error={etfError} />
        </div>
      </div>
    )
  }

  return (
    <div className="animate-fadeIn">
      {/* Sticky 헤더 */}
      <ETFHeader etf={etf} />

      {/* ========================================== */}
      {/* 기본 보기: 누구나 이해할 수 있는 핵심 정보   */}
      {/* ========================================== */}

      {/* 1. 투자 인사이트 요약 (한눈에 보는 핵심 포인트) */}
      <InsightSummary
        pricesData={pricesData}
        tradingFlowData={tradingFlowData}
      />

      {/* 2. 투자 전략 (단기/중기/장기 방향) */}
      <div className="mb-6">
        <StrategySummary 
          ticker={ticker} 
          period={insightsPeriod}
          insights={insightsData}
          isLoading={insightsLoading}
          error={insightsError}
        />
      </div>

      {/* 3. 기본 정보 + 내 투자 현황 */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 mb-4">
        {/* 종목 정보 */}
        <div className="card lg:col-span-2">
          <h3 className="text-lg font-semibold mb-3 text-gray-900 dark:text-gray-100">종목 정보</h3>
          <div className="grid grid-cols-3 gap-x-4 gap-y-2">
            <div>
              <span className="text-sm text-gray-500 dark:text-gray-400">티커</span>
              <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">{etf?.ticker}</p>
            </div>
            <div>
              <span className="text-sm text-gray-500 dark:text-gray-400">타입</span>
              <p className="text-base font-semibold mt-0.5">
                <span className={`inline-block px-2 py-1 rounded text-xs ${
                  etf?.type === 'ETF'
                    ? 'bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300'
                    : 'bg-green-100 dark:bg-green-900 text-green-700 dark:text-green-300'
                }`}>
                  {etf?.type}
                </span>
              </p>
            </div>
            <div>
              <span className="text-sm text-gray-500 dark:text-gray-400">테마</span>
              <p className="text-base font-semibold mt-0.5 line-clamp-1 text-gray-900 dark:text-gray-100">{etf?.theme}</p>
            </div>
            {etf?.purchase_date && (
              <div>
                <span className="text-sm text-gray-500 dark:text-gray-400">구매일</span>
                <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                  {format(new Date(etf.purchase_date), 'yyyy-MM-dd')}
                </p>
              </div>
            )}
          </div>

          {/* 펀더멘털 지표 — 네이버증권 등 국내 증권앱이 종목상세에 관례적으로 노출하는
              항목만 표시한다. ETF의 return_1m/3m/1y는 이 앱이 이미 화면에 쓰는
              metrics.py 기준 수익률과 산출 기준이 달라 "같은 개념, 다른 값" 혼란을
              만들 수 있어 의도적으로 제외했다. */}
          {etf?.type === 'STOCK' && fundamentalsData?.stock && (
            <div className="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700">
              <h4 className="text-sm font-semibold mb-2 text-gray-700 dark:text-gray-300">펀더멘털</h4>
              <div className="grid grid-cols-3 gap-x-4 gap-y-2">
                {fundamentalsData.stock.per != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">PER</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {formatPrice(fundamentalsData.stock.per)}배
                    </p>
                  </div>
                )}
                {fundamentalsData.stock.pbr != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">PBR</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {formatPrice(fundamentalsData.stock.pbr)}배
                    </p>
                  </div>
                )}
                {fundamentalsData.stock.eps != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">EPS</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {formatPrice(fundamentalsData.stock.eps)}원
                    </p>
                  </div>
                )}
                {fundamentalsData.stock.dividend_yield != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">배당수익률</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {fundamentalsData.stock.dividend_yield.toFixed(2)}%
                    </p>
                  </div>
                )}
                {fundamentalsData.stock.foreign_rate != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">외국인 지분율</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {fundamentalsData.stock.foreign_rate.toFixed(2)}%
                    </p>
                  </div>
                )}
                {fundamentalsData.stock.market_value != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">시가총액</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {fundamentalsData.stock.market_value}
                    </p>
                  </div>
                )}
                {fundamentalsData.stock.high_52w != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">52주 최고</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {formatPrice(fundamentalsData.stock.high_52w)}원
                    </p>
                  </div>
                )}
                {fundamentalsData.stock.low_52w != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">52주 최저</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {formatPrice(fundamentalsData.stock.low_52w)}원
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}
          {etf?.type === 'ETF' && fundamentalsData?.etf && (
            <div className="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700">
              <h4 className="text-sm font-semibold mb-2 text-gray-700 dark:text-gray-300">펀더멘털</h4>
              <div className="grid grid-cols-3 gap-x-4 gap-y-2">
                {fundamentalsData.etf.issuer_name != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">운용사</span>
                    <p className="text-base font-semibold mt-0.5 line-clamp-1 text-gray-900 dark:text-gray-100">
                      {fundamentalsData.etf.issuer_name}
                    </p>
                  </div>
                )}
                {fundamentalsData.etf.nav != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">NAV</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {formatPrice(fundamentalsData.etf.nav)}원
                    </p>
                  </div>
                )}
                {fundamentalsData.etf.deviation_rate != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">괴리율</span>
                    <p className={`text-base font-semibold mt-0.5 ${getPriceChangeColor(fundamentalsData.etf.deviation_rate)}`}>
                      {formatPercent(fundamentalsData.etf.deviation_rate)}
                    </p>
                  </div>
                )}
                {fundamentalsData.etf.total_nav != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">순자산총액</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {fundamentalsData.etf.total_nav}
                    </p>
                  </div>
                )}
                {fundamentalsData.etf.total_fee != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">총보수</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {fundamentalsData.etf.total_fee.toFixed(2)}%
                    </p>
                  </div>
                )}
                {fundamentalsData.etf.dividend_yield != null && (
                  <div>
                    <span className="text-sm text-gray-500 dark:text-gray-400">분배금수익률</span>
                    <p className="text-base font-semibold mt-0.5 text-gray-900 dark:text-gray-100">
                      {fundamentalsData.etf.dividend_yield.toFixed(2)}%
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ETF 주요 구성자산 (상위 10개 종목) */}
          {etf?.type === 'ETF' && fundamentalsData?.holdings?.length > 0 && (
            <div className="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700">
              <h4 className="text-sm font-semibold mb-2 text-gray-700 dark:text-gray-300">
                ETF 주요 구성자산
              </h4>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-xs text-gray-500 dark:text-gray-400 border-b border-gray-200 dark:border-gray-700">
                      <th className="text-left py-1.5 font-medium">종목명</th>
                      <th className="text-right py-1.5 font-medium">비중</th>
                      <th className="text-right py-1.5 font-medium">전일대비</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fundamentalsData.holdings.map((h) => {
                      // 토스 실시간 시세가 있으면 그 값으로 전일대비를 계산(1초 주기 갱신),
                      // 없으면 백엔드가 채워준 값(네이버 동기 조회 또는 DB 값)으로 폴백.
                      const holdingQuote = quotes?.[h.stock_code]
                      const liveChangePct = holdingQuote?.last != null && holdingQuote?.prev_close
                        ? ((holdingQuote.last - holdingQuote.prev_close) / holdingQuote.prev_close) * 100
                        : null
                      const changePct = liveChangePct ?? h.daily_change_pct

                      return (
                        <tr key={h.stock_code || h.seq} className="border-b border-gray-100 dark:border-gray-800 last:border-0">
                          <td className="py-1.5 text-gray-900 dark:text-gray-100">
                            {!h.stock_code ? (
                              // 종목코드 없는 구성종목(해외자산·선물 등)은 조회·추가 불가
                              <span>{h.stock_name}</span>
                            ) : registeredTickers.has(h.stock_code) ? (
                              // 이미 종목관리에 등록됨 → 상세 페이지로 이동
                              <Link
                                to={`/etf/${h.stock_code}`}
                                className="text-primary-600 dark:text-primary-400 hover:underline transition-colors"
                              >
                                {h.stock_name}
                              </Link>
                            ) : (
                              // 미등록 → 종목관리 추가 폼으로 프리필 이동
                              <button
                                type="button"
                                onClick={() => navigate('/settings', {
                                  state: {
                                    addStock: {
                                      ticker: h.stock_code,
                                      name: h.stock_name,
                                      type: 'STOCK',
                                      theme: '',
                                    },
                                  },
                                })}
                                className="group inline-flex items-center gap-1 text-left text-gray-900 dark:text-gray-100 hover:text-primary-600 dark:hover:text-primary-400 transition-colors"
                                title="종목관리에 추가"
                              >
                                {h.stock_name}
                                <span className="text-xs text-gray-400 dark:text-gray-500 opacity-0 group-hover:opacity-100 transition-opacity">＋추가</span>
                              </button>
                            )}
                          </td>
                          <td className="py-1.5 text-right text-gray-700 dark:text-gray-300">
                            {h.weight != null ? `${h.weight.toFixed(2)}%` : '-'}
                          </td>
                          <td className={`py-1.5 text-right font-medium ${getPriceChangeColor(changePct)}`}>
                            <SessionBadge quote={holdingQuote} className="mr-1" />
                            {formatPercent(changePct)}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        {/* 최근 가격 정보 */}
        <div className="card">
          <h3 className="text-lg font-semibold mb-3 text-gray-900 dark:text-gray-100">최근 가격 정보</h3>
          {latestPrice || hasLiveQuote ? (
            <div className="space-y-3">
              {/* 일자 */}
              <div className="pb-3 border-b border-gray-200 dark:border-gray-700">
                <span className="text-sm text-gray-500 dark:text-gray-400">기준일</span>
                <p className="text-lg font-bold mt-0.5 text-gray-900 dark:text-gray-100">
                  {latestPrice?.date ? format(new Date(latestPrice.date), 'yyyy-MM-dd') : '-'}
                </p>
              </div>
              {/* 핵심 가격 정보 */}
              <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                <div>
                  <span className="text-sm text-gray-500 dark:text-gray-400">종가</span>
                  <p className="text-xl font-bold mt-0.5 text-gray-900 dark:text-gray-100">
                    {formatPrice(effectivePrice)}
                    <SessionBadge quote={liveQuote} className="ml-1.5 -translate-y-0.5" />
                  </p>
                </div>
                <div>
                  <span className="text-sm text-gray-500 dark:text-gray-400">전일 대비</span>
                  <p className={`text-xl font-bold mt-0.5 ${getPriceChangeColor(dailyChangePct)}`}>
                    {formatPercent(dailyChangePct)}
                  </p>
                </div>
                {etf?.purchase_price && (
                  <>
                    <div>
                      <span className="text-sm text-gray-500 dark:text-gray-400">매입가</span>
                      <p className="text-xl font-bold mt-0.5 text-gray-900 dark:text-gray-100">{formatPrice(etf.purchase_price)}</p>
                    </div>
                    {purchaseReturn !== null && (
                      <div>
                        <span className="text-sm text-gray-500 dark:text-gray-400">매입 대비 수익률</span>
                        <p className={`text-xl font-bold mt-0.5 ${getPriceChangeColor(purchaseReturn)}`}>
                          {formatPercent(purchaseReturn)}
                        </p>
                      </div>
                    )}
                  </>
                )}
                <div>
                  <span className="text-sm text-gray-500 dark:text-gray-400">보유 수량</span>
                  <p className="text-xl font-bold mt-0.5 text-gray-900 dark:text-gray-100">
                    {etf?.quantity != null && etf.quantity !== undefined ? formatNumber(etf.quantity) : '-'}
                  </p>
                </div>
                <div>
                  <span className="text-sm text-gray-500 dark:text-gray-400">총 투자 금액</span>
                  <p className="text-xl font-bold mt-0.5 text-gray-900 dark:text-gray-100">
                    {totalInvestment != null && totalInvestment !== undefined ? formatPrice(totalInvestment) : '-'}
                  </p>
                </div>
              </div>

              {/* 평가 금액 / 손익 */}
              {(evaluationAmount != null || currentProfitLoss != null) && (
                <div className="grid grid-cols-2 gap-3 pt-3 border-t border-gray-200 dark:border-gray-700">
                  <div className="bg-blue-50 dark:bg-blue-900/30 rounded-lg p-3">
                    <span className="text-xs text-blue-600 dark:text-blue-400">평가 금액</span>
                    <p className="text-lg font-bold text-blue-700 dark:text-blue-300 mt-0.5">
                      {evaluationAmount != null ? formatPrice(evaluationAmount) : '-'}
                    </p>
                  </div>
                  <div className={`rounded-lg p-3 ${
                    currentProfitLoss != null && currentProfitLoss >= 0
                      ? 'bg-red-50 dark:bg-red-900/30'
                      : 'bg-blue-50 dark:bg-blue-900/30'
                  }`}>
                    <span className={`text-xs ${
                      currentProfitLoss != null && currentProfitLoss >= 0
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-blue-600 dark:text-blue-400'
                    }`}>현재 손익</span>
                    <p className={`text-lg font-bold mt-0.5 ${getPriceChangeColor(currentProfitLoss)}`}>
                      {currentProfitLoss != null
                        ? `${currentProfitLoss >= 0 ? '+' : ''}${formatPrice(currentProfitLoss)}`
                        : '-'
                      }
                    </p>
                    {purchaseReturn !== null && (
                      <span className={`text-xs ${getPriceChangeColor(purchaseReturn)}`}>
                        ({formatPercent(purchaseReturn)})
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <p className="text-gray-500 dark:text-gray-400">가격 데이터가 없습니다</p>
          )}
        </div>
      </div>

      {/* 4. 날짜 범위 선택 + 가격 차트 (가장 기본적인 차트) */}
      <DateRangeSelector
        key={`${defaultRangeFromSettings}-${settings.defaultDateRange}`}
        onDateRangeChange={handleDateRangeChange}
        defaultRange={defaultRangeFromSettings}
      />

      <ErrorBoundary fallback={({ resetError }) => (
        <div className="card mb-4 text-center py-8 text-gray-500 dark:text-gray-400">
          <p>차트를 불러오는 중 오류가 발생했습니다.</p>
          <button onClick={resetError} className="mt-2 text-blue-600 dark:text-blue-400 text-sm underline">다시 시도</button>
        </div>
      )}>
      <ETFCharts
        pricesData={livePricesData}
        tradingFlowData={tradingFlowData}
        ticker={ticker}
        dateRange={dateRange.range}
        pricesLoading={pricesLoading}
        pricesFetching={pricesFetching}
        tradingFlowLoading={tradingFlowLoading}
        tradingFlowFetching={tradingFlowFetching}
        pricesError={pricesError}
        tradingFlowError={tradingFlowError}
        refetchPrices={refetchPrices}
        refetchTradingFlow={refetchTradingFlow}
        priceChartScrollRef={priceChartScrollRef}
        tradingFlowChartScrollRef={tradingFlowChartScrollRef}
        onPriceChartScroll={handlePriceChartScroll}
        onTradingFlowChartScroll={handleTradingFlowChartScroll}
        purchasePrice={etf?.purchase_price}
        rsiData={rsiData}
        macdData={macdData}
        showRSI={showRSI}
        showMACD={showMACD}
        onToggleRSI={() => setShowRSI(v => !v)}
        onToggleMACD={() => setShowMACD(v => !v)}
        showTechnicalSection={true}
      />
      </ErrorBoundary>

      {/* 5. 오늘의 실시간 체결 (분봉 차트) */}
      <div className="card mb-4">
        {/* 머리줄: 넓은 화면(md 이상)은 왼쪽 묶음·오른쪽 묶음 한 줄. 휴대폰처럼 좁으면 제목만 첫 줄에 두고
            나머지(확대·날짜·네이버·새로고침)는 아랫줄로 내린다 — 두 묶음을 contents로 풀어 바깥 flex-wrap에
            참여시킨다. 폴백 배지 등으로 넓은 화면에서도 모자라면 글자를 접지 않고 줄을 바꾼다(flex-wrap 유지). */}
        <div className="flex flex-wrap items-center gap-2 mb-4 md:justify-between">
          <div className="contents md:flex md:flex-wrap md:items-center md:gap-2">
            <h3 className="basis-full md:basis-auto whitespace-nowrap text-lg font-semibold text-gray-900 dark:text-gray-100">
              오늘의 가격 흐름
            </h3>
            {/* 한 화면 보기 토글: 켜면 전체 세션을 화면 폭에 맞춰(스크롤 없이) 표시 */}
            <button
              onClick={() => setIntradayFit((v) => !v)}
              className={`p-1 rounded border transition-colors ${
                intradayFit
                  ? 'border-primary-500 text-primary-600 dark:text-primary-400 bg-primary-50 dark:bg-primary-900/20'
                  : 'border-gray-300 dark:border-gray-600 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700'
              }`}
              title={intradayFit ? '스크롤 보기로 전환' : '한 화면에 보기'}
              aria-label={intradayFit ? '스크롤 보기로 전환' : '한 화면에 보기'}
              aria-pressed={intradayFit}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                {intradayFit ? (
                  // 스크롤 보기로 전환: 가로로 넓히는(펼치는) 화살표
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 8l-4 4 4 4m6-8l4 4-4 4M3 12h18" />
                ) : (
                  // 한 화면에 보기: 가로로 모으는(맞추는) 화살표
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 8l4 4-4 4m16-8l-4 4 4 4M9 12h6" />
                )}
              </svg>
            </button>
            {intradayData?.date && (
              <span className="whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                {intradayData.date}
              </span>
            )}
            {isIntradayFallbackDay && (
              <span className="whitespace-nowrap text-xs px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400">
                오늘 거래 없음 · 최근 거래일 표시
              </span>
            )}
            <a
              href={`https://stock.naver.com/domestic/stock/${ticker}/price`}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                e.preventDefault()
                window.open(
                  `https://stock.naver.com/domestic/stock/${ticker}/price`,
                  '_blank',
                  'width=1300,height=800,noopener,noreferrer'
                )
              }}
              className="btn btn-outline btn-sm whitespace-nowrap"
            >
              네이버 증권
            </a>
            {intradayCollecting && (
              <span className="whitespace-nowrap text-xs text-blue-500 animate-pulse">
                {intradayData?.background_collect_started ? '수집 중...' : '갱신 중...'}
              </span>
            )}
          </div>
          {/* 좁은 화면: 이 묶음도 contents로 풀어 새로고침은 '네이버 증권' 바로 옆에 두고,
              시각 범위는 맨 아랫줄 맨 앞(order-last + basis-full)으로 보낸다. 넓은 화면은 오른쪽 끝 한 묶음
              (md:order-first로 시각이 새로고침 앞). DOM은 새로고침→시각 순이라 낭독 순서가 화면과 같다. */}
          <div className="contents md:flex md:ml-auto md:items-center md:gap-2">
            <button
              onClick={handleIntradayRefresh}
              className="btn btn-outline btn-sm"
              disabled={intradayCollecting}
              title="새로고침"
              aria-label="새로고침"
            >
              <svg className={`w-4 h-4 ${intradayCollecting ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
            </button>
            {intradayData?.first_time && intradayData?.last_time && (
              <span className="order-last basis-full md:order-first md:basis-auto whitespace-nowrap text-xs text-gray-400 dark:text-gray-500">
                {intradayData.first_time} ~ {intradayData.last_time}
              </span>
            )}
          </div>
        </div>

        {intradayLoading ? (
          <div className="flex items-center justify-center h-[300px]">
            <Spinner />
          </div>
        ) : intradayError ? (
          <div className="flex flex-col items-center justify-center h-[300px] text-gray-500 dark:text-gray-400">
            <p>데이터를 불러올 수 없습니다</p>
            <button
              onClick={() => refetchIntraday()}
              className="mt-2 text-sm text-blue-500 hover:underline"
            >
              다시 시도
            </button>
          </div>
        ) : intradayData?.background_collect_started && !(intradayData?.data?.length > 0) ? (
          // 데이터가 아직 없을 때만 수집 중 안내. 데이터가 있으면 백그라운드 재수집 중에도
          // 기존 차트를 계속 보여준다(헤더의 갱신 스피너가 재수집 상태를 표시).
          <div className="flex flex-col items-center justify-center h-[300px] text-gray-500 dark:text-gray-400 gap-2">
            <Spinner />
            <p className="text-sm">데이터 수집 중입니다.</p>
            <p className="text-xs text-gray-400 dark:text-gray-500">
              잠시 후 자동으로 갱신됩니다.
            </p>
          </div>
        ) : (
          <IntradayChart
            data={mergedIntradayData}
            ticker={ticker}
            height={300}
            previousClose={intradayBaseClose}
            purchasePrice={etf?.purchase_price}
            pivotLevels={supportResistanceData?.pivot}
            fitToWidth={intradayFit}
          />
        )}

        {intradayData?.count === 0 && !intradayLoading && !intradayData?.background_collect_started && (
          <p className="text-center text-sm text-gray-400 dark:text-gray-500 mt-2">
            장중이 아니거나 휴장일입니다. 장 시작 후 데이터가 수집됩니다.
          </p>
        )}
      </div>

      {/* 6. 최근 뉴스 */}
      <ErrorBoundary fallback={() => (
        <div className="card mb-4 text-center py-6 text-gray-500 dark:text-gray-400">뉴스를 불러오는 중 오류가 발생했습니다.</div>
      )}>
        <div className="card mb-4">
          <h3 className="text-lg font-semibold mb-3 text-gray-900 dark:text-gray-100">최근 뉴스</h3>
          <NewsTimeline ticker={ticker} newsData={newsData} isLoading={newsLoading} error={newsError} />
        </div>
      </ErrorBoundary>

      {/* ========================================== */}
      {/* 고급 분석: 전문 투자자를 위한 상세 지표      */}
      {/* ========================================== */}

      {/* 가격 데이터 테이블 */}
      <div className="space-y-4 animate-fadeIn">
          {pricesData && pricesData.length > 0 && (
            <div className="card">
              <button
                onClick={() => setIsTableExpanded(!isTableExpanded)}
                className="w-full flex items-center justify-between text-left"
              >
                <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                  가격 데이터 ({pricesData.length}건)
                </h3>
                <span className="text-sm text-gray-400 dark:text-gray-500 flex items-center gap-1">
                  {isTableExpanded ? (
                    <>접기 <span className="text-xs">▲</span></>
                  ) : (
                    <>펼치기 <span className="text-xs">▼</span></>
                  )}
                </span>
              </button>

              {isTableExpanded && (
                <div className="mt-4">
                  <PriceTable data={pricesData} itemsPerPage={20} />
                </div>
              )}
            </div>
          )}
        </div>
    </div>
  )
}

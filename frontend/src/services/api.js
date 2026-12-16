import axios from 'axios'
import {
  DEFAULT_API_TIMEOUT,
  FAST_API_TIMEOUT,
  NORMAL_API_TIMEOUT,
  LONG_API_TIMEOUT,
  ERROR_MESSAGES,
} from '../constants'

// 프록시를 사용하도록 상대 경로로 설정
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api'

// API Key. 데스크톱 앱은 빌드 시점 VITE_API_KEY 대신 Electron이 index.html에 주입한
// window.__API_KEY__를 런타임에 우선 사용한다(desktop/main.js registerAppProtocol 참고,
// 설치마다 자동 생성되는 키라 빌드에 고정해 구울 수 없다).
const API_KEY = (typeof window !== 'undefined' && window.__API_KEY__) || import.meta.env.VITE_API_KEY

// 실시간 시세 WebSocket URL.
// - 데스크톱 앱(dmg)은 빌드 시 VITE_API_TARGET(내장 백엔드 주소)을 구워 넣으므로 그 주소로 직접 연결한다.
// - 개발 서버는 페이지와 같은 출처로 연결하고 Vite 프록시('/ws', vite.config.js)가 백엔드로 넘긴다.
//   그래야 맥 로컬(http://localhost:5173)과 Tailscale 모바일(https://…ts.net) 양쪽에서 붙는다 —
//   localhost:8000 고정이면 휴대폰에선 휴대폰 자신을 가리키고, HTTPS 페이지에선 ws://가 막힌다.
export function realtimeWsBase(apiTarget = import.meta.env.VITE_API_TARGET, loc = globalThis.location) {
  if (apiTarget) return apiTarget.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws/realtime'
  const scheme = loc?.protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${loc?.host || 'localhost:8000'}/ws/realtime`
}
const REALTIME_WS_BASE = realtimeWsBase()

// 기본 Axios 인스턴스 생성 (기본 타임아웃 사용)
const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: DEFAULT_API_TIMEOUT,
  headers: {
    'Content-Type': 'application/json',
    // CSRF 방어: 백엔드는 상태 변경 요청에 이 헤더를 요구한다(backend/app/security.py
    // CsrfGuardMiddleware). 커스텀 헤더라 다른 사이트는 CORS 프리플라이트에 막혀 붙일 수 없다.
    'X-Requested-With': 'XMLHttpRequest',
  },
})

// 백엔드 연결 확인 (배포 시 VITE_API_BASE_URL 기준으로 요청, 상대 경로로 /api/health 도달)
export const getHealthCheck = () =>
  api.get('health', { timeout: FAST_API_TIMEOUT })

// API_KEY가 없으면(기본값) 그대로 연결, 있으면 연결 직전 1회용 티켓을 발급받아
// 장기 비밀키 대신 그 티켓만 쿼리파라미터로 실어 보낸다(로그·브라우저 히스토리에
// 장기 키가 남지 않도록) — 브라우저 네이티브 WebSocket은 커스텀 헤더를 못 붙인다.
export async function getRealtimeWsUrl() {
  if (!API_KEY) return REALTIME_WS_BASE
  const { data } = await api.post('/realtime/ws-ticket')
  return `${REALTIME_WS_BASE}?ticket=${encodeURIComponent(data.ticket)}`
}

// 요청 인터셉터
api.interceptors.request.use(
  (config) => {
    // API Key가 설정된 경우 모든 요청에 추가
    if (API_KEY) {
      config.headers['X-API-Key'] = API_KEY
    }
    return config
  },
  (error) => Promise.reject(error)
)

// 응답 인터셉터
api.interceptors.response.use(
  (response) => response,
  (error) => {
    // 에러 응답 처리
    if (error.response) {
      // 서버 응답이 있는 경우. 본문이 없거나(null) JSON이 아닐 수 있으므로
      // detail 접근은 옵셔널 체이닝으로 방어한다(인터셉터 자체가 던지지 않게).
      const { status, data } = error.response
      const detail = data?.detail

      switch (status) {
        case 400:
          error.message = detail || ERROR_MESSAGES.BAD_REQUEST
          break
        case 401:
          error.message = detail || '인증이 필요합니다. API 키를 확인해주세요.'
          break
        case 404:
          error.message = detail || ERROR_MESSAGES.NOT_FOUND
          break
        case 500:
          error.message = detail || ERROR_MESSAGES.SERVER_ERROR
          break
        default:
          error.message = detail || ERROR_MESSAGES.SERVER_ERROR
      }
    } else if (error.request) {
      // 요청은 보냈으나 응답이 없는 경우
      console.error('[API] 서버 응답 없음:', error.request)
      if (error.code === 'ECONNABORTED' || error.message.includes('timeout')) {
        error.message = ERROR_MESSAGES.TIMEOUT_ERROR
      } else {
        error.message = ERROR_MESSAGES.NETWORK_ERROR
      }
    } else {
      // 요청 설정 중 오류 발생
      console.error('[API] 요청 설정 에러:', error)
      error.message = error.message || ERROR_MESSAGES.SERVER_ERROR
    }

    return Promise.reject(error)
  }
)

// ETF API 서비스
export const etfApi = {
  // 전체 종목 조회 (빠른 조회)
  getAll: () => api.get('/etfs/', { timeout: FAST_API_TIMEOUT }),

  // 개별 종목 정보 (빠른 조회)
  getDetail: (ticker) => api.get(`/etfs/${ticker}`, { timeout: FAST_API_TIMEOUT }),

  // 가격 데이터 조회 (일반 조회)
  getPrices: (ticker, params = {}) => {
    const { startDate, endDate, days } = params
    return api.get(`/etfs/${ticker}/prices`, {
      timeout: NORMAL_API_TIMEOUT,
      params: {
        start_date: startDate,
        end_date: endDate,
        days
      }
    })
  },

  // 매매 동향 조회 (일반 조회)
  getTradingFlow: (ticker, params = {}) => {
    const { startDate, endDate, days } = params
    return api.get(`/etfs/${ticker}/trading-flow`, {
      timeout: NORMAL_API_TIMEOUT,
      params: {
        start_date: startDate,
        end_date: endDate,
        days
      }
    })
  },

  // 펀더멘털 조회 (ETF: NAV 추이 + 구성종목, STOCK: 재무 지표) (일반 조회)
  getFundamentals: (ticker) => api.get(`/etfs/${ticker}/fundamentals`, { timeout: NORMAL_API_TIMEOUT }),

  // 종목 인사이트 조회 (일반 조회)
  getInsights: (ticker, period = '1m') =>
    api.get(`/etfs/${ticker}/insights`, {
      timeout: NORMAL_API_TIMEOUT,
      params: { period }
    }),

  // 종목 비교 (일반 조회)
  compare: (params = {}) => {
    return api.get('/etfs/compare', {
      timeout: NORMAL_API_TIMEOUT,
      params
    })
  },

  // 배치 요약 조회 (일반 조회) - N+1 쿼리 최적화
  getBatchSummary: (tickers, priceDays = 10, newsLimit = 5) => {
    return api.post('/etfs/batch-summary', {
      tickers,
      price_days: priceDays,
      news_limit: newsLimit
    }, {
      timeout: NORMAL_API_TIMEOUT
    })
  },

  // 여러 종목 당일 분봉 배치 조회 (대시보드 히트맵 스파크라인용)
  getBatchIntraday: (tickers) => {
    return api.post('/etfs/batch-intraday', { tickers }, {
      timeout: NORMAL_API_TIMEOUT
    })
  },

  // 분봉(시간별 체결) 데이터 조회 (자동 수집 시 오래 걸릴 수 있음)
  getIntraday: (ticker, params = {}) => {
    const { targetDate, autoCollect = true, forceRefresh = false } = params
    return api.get(`/etfs/${ticker}/intraday`, {
      timeout: LONG_API_TIMEOUT,
      params: {
        target_date: targetDate,
        auto_collect: autoCollect,
        force_refresh: forceRefresh
      }
    })
  },

  // AI 분석 프롬프트 생성 (API 호출 없이 프롬프트만 반환)
  getAIPrompt: (ticker) =>
    api.get(`/etfs/${ticker}/ai-prompt`, { timeout: FAST_API_TIMEOUT }),

  // 복수 종목 통합 비교 분석 프롬프트 생성
  getAIPromptMulti: (stocks) =>
    api.post('/etfs/ai-prompt-multi', { stocks }, { timeout: FAST_API_TIMEOUT }),
}

// News API 서비스
export const newsApi = {
  // 종목별 뉴스 조회 (분석 결과 포함)
  getByTicker: (ticker, params = {}) => {
    const { startDate, endDate, days, limit, analyze = true } = params
    return api.get(`/news/${ticker}`, {
      timeout: NORMAL_API_TIMEOUT,
      params: {
        start_date: startDate,
        end_date: endDate,
        days,
        limit,
        analyze
      }
    })
  },
}

// 전체 수집 완료를 기다리는 폴링 간격·상한
const COLLECT_POLL_MS = 2000
const COLLECT_WAIT_LIMIT_MS = 60 * 60 * 1000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Data Collection API 서비스
export const dataApi = {
  /**
   * 전체 종목 데이터 수집 (긴 작업).
   * 백엔드는 수집을 백그라운드로 시작하고 즉시 응답하므로(수 분짜리 HTTP 요청을 붙잡지
   * 않도록), 여기서 진행률을 폴링해 끝날 때까지 기다린 뒤 예전과 같은 {data: {result}}
   * 형태로 돌려준다. 이미 다른 전체 수집이 돌고 있으면 그 수집의 결과를 기다린다.
   */
  collectAll: async (days = 10, { pollMs = COLLECT_POLL_MS } = {}) => {
    const start = await api.post('/data/collect-all', null, { timeout: FAST_API_TIMEOUT, params: { days } })
    const deadline = Date.now() + COLLECT_WAIT_LIMIT_MS
    while (Date.now() < deadline) {
      const { data: progress } = await api.get('/data/collect-progress', { timeout: FAST_API_TIMEOUT })
      if (progress.status === 'completed') {
        return { data: { message: start.data?.message, result: progress.result } }
      }
      if (progress.status === 'error') {
        throw new Error(progress.error || '데이터 수집에 실패했습니다')
      }
      await sleep(pollMs)
    }
    throw new Error('데이터 수집이 제한 시간 안에 끝나지 않았습니다')
  },

  // 스케줄러 상태 조회 (빠른 조회)
  getSchedulerStatus: () => api.get('/data/scheduler-status', { timeout: FAST_API_TIMEOUT }),

  // 데이터베이스 통계 조회 (일반 조회)
  getStats: () => api.get('/data/stats', { timeout: NORMAL_API_TIMEOUT }),

  // 데이터베이스 초기화 (위험!) (긴 작업)
  reset: () => api.delete('/data/reset', { timeout: LONG_API_TIMEOUT }),

  // 전체 데이터 수집 진행률 조회 (빠른 조회)
  getCollectProgress: () => api.get('/data/collect-progress', { timeout: FAST_API_TIMEOUT }),
}

// Health Check API
export const healthApi = {
  check: () => api.get('/health', { timeout: FAST_API_TIMEOUT }),
}

// Settings API 서비스
export const settingsApi = {
  // 종목 목록 조회 (stocks.json 기반) (빠른 조회)
  getStocks: () => api.get('/settings/stocks', { timeout: FAST_API_TIMEOUT }),

  // 종목 추가 (일반 작업)
  createStock: (data) => api.post('/settings/stocks', data, { timeout: NORMAL_API_TIMEOUT }),

  // 종목 수정 (일반 작업)
  updateStock: (ticker, data) => api.put(`/settings/stocks/${ticker}`, data, { timeout: NORMAL_API_TIMEOUT }),

  // 종목 삭제 (일반 작업)
  deleteStock: (ticker) => api.delete(`/settings/stocks/${ticker}`, { timeout: NORMAL_API_TIMEOUT }),

  // 종목 유효성 검증 (네이버 금융 스크래핑) (일반 조회)
  validateTicker: (ticker) => api.get(`/settings/stocks/${ticker}/validate`, { timeout: NORMAL_API_TIMEOUT }),

  // 종목 검색 (자동완성용) (빠른 조회)
  searchStocks: (query, type = null) => {
    const params = { q: query }
    if (type) params.type = type
    return api.get('/settings/stocks/search', { params, timeout: FAST_API_TIMEOUT })
  },

  // 종목 목록 수집 트리거 (긴 작업)
  collectTickerCatalog: () => api.post('/settings/ticker-catalog/collect', null, { timeout: LONG_API_TIMEOUT }),

  // 종목 목록 수집 진행률 조회 (빠른 조회)
  getTickerCatalogProgress: () => api.get('/settings/ticker-catalog/collect-progress', { timeout: FAST_API_TIMEOUT }),

  // 종목 카탈로그(발굴 유니버스) 전체 삭제
  clearTickerCatalog: () => api.delete('/settings/ticker-catalog', { timeout: NORMAL_API_TIMEOUT }),

  // 종목 순서 변경 (일반 작업)
  reorderStocks: (tickers) => api.post('/settings/stocks/reorder', tickers, { timeout: NORMAL_API_TIMEOUT }),

  // API 키 조회 (마스킹된 값)
  getApiKeys: (raw = false) => api.get('/settings/api-keys', { params: { raw }, timeout: FAST_API_TIMEOUT }),

  // API 키 저장
  updateApiKeys: (data) => api.put('/settings/api-keys', data, { timeout: NORMAL_API_TIMEOUT }),

  // 스케줄러 설정(분봉 수집 주기) 조회
  getSchedulerSettings: () => api.get('/settings/scheduler', { timeout: FAST_API_TIMEOUT }),

  // 스케줄러 설정(분봉 수집 주기) 변경
  updateSchedulerSettings: (data) => api.put('/settings/scheduler', data, { timeout: NORMAL_API_TIMEOUT }),

  // 매수/매도 거래내역 조회(최신순)
  getTransactions: (ticker) =>
    api.get(`/settings/stocks/${ticker}/transactions`, { timeout: FAST_API_TIMEOUT }),

  // 거래내역 추가(매수/매도)
  createTransaction: (ticker, data) =>
    api.post(`/settings/stocks/${ticker}/transactions`, data, { timeout: NORMAL_API_TIMEOUT }),

  // 거래내역 수정
  updateTransaction: (transactionId, data) =>
    api.put(`/settings/stocks/transactions/${transactionId}`, data, { timeout: NORMAL_API_TIMEOUT }),

  // 거래내역 삭제
  deleteTransaction: (transactionId) =>
    api.delete(`/settings/stocks/transactions/${transactionId}`, { timeout: NORMAL_API_TIMEOUT }),
}

// Alert (목표가/알림) API 서비스
export const alertApi = {
  // 알림 규칙 목록 조회(ticker 생략 시 전체)
  getRules: (ticker) => api.get('/alerts/rules', { params: ticker ? { ticker } : {}, timeout: FAST_API_TIMEOUT }),

  // 알림 규칙 생성
  createRule: (data) => api.post('/alerts/rules', data, { timeout: NORMAL_API_TIMEOUT }),

  // 알림 규칙 수정(활성화/비활성화 등)
  updateRule: (ruleId, data) => api.put(`/alerts/rules/${ruleId}`, data, { timeout: NORMAL_API_TIMEOUT }),

  // 알림 규칙 삭제
  deleteRule: (ruleId) => api.delete(`/alerts/rules/${ruleId}`, { timeout: NORMAL_API_TIMEOUT }),

  // 발생 이력 조회
  getEvents: (params = {}) => api.get('/alerts/events', { params, timeout: FAST_API_TIMEOUT }),

  // 안 읽은 이벤트 개수(헤더 뱃지용, 짧은 주기 폴링)
  getUnreadCount: () => api.get('/alerts/events/unread-count', { timeout: FAST_API_TIMEOUT }),

  // 이벤트 일괄 읽음 처리
  markEventsRead: (eventIds) => api.post('/alerts/events/read', { event_ids: eventIds }, { timeout: NORMAL_API_TIMEOUT }),
}

// Simulation API 서비스
export const simulationApi = {
  // 일시 투자 시뮬레이션 (긴 작업 - 자동 수집 가능)
  lumpSum: (data) => api.post('/simulation/lump-sum', data, { timeout: LONG_API_TIMEOUT }),

  // 적립식 투자 시뮬레이션 (긴 작업)
  dca: (data) => api.post('/simulation/dca', data, { timeout: LONG_API_TIMEOUT }),

  // 포트폴리오 시뮬레이션 (긴 작업)
  portfolio: (data) => api.post('/simulation/portfolio', data, { timeout: LONG_API_TIMEOUT }),
}

// Scanner API 서비스 (조건 검색, 테마 탐색, 추천)
export const scannerApi = {
  // 조건 검색 (일반 조회)
  search: (params = {}) => api.get('/scanner', { params, timeout: NORMAL_API_TIMEOUT }),

  // 테마 탐색 (일반 조회)
  getThemes: () => api.get('/scanner/themes', { timeout: NORMAL_API_TIMEOUT }),

  // 추천 프리셋 (일반 조회)
  getRecommendations: (limit = 5) =>
    api.get('/scanner/recommendations', { params: { limit }, timeout: NORMAL_API_TIMEOUT }),

  // 데이터 수집 트리거 (긴 작업). force=false면 최신일 때 {status:'fresh'} 반환.
  // mode: 'full'(발굴 지표 딥수집) | 'intraday'(금일 추세 — 분봉만)
  collectData: (force = false, mode = 'full') =>
    api.post('/scanner/collect-data', null, { params: { force, mode }, timeout: FAST_API_TIMEOUT }),

  // 발굴 지표 최신 여부 {fresh, last_updated, missing} (빠른 조회)
  getFreshness: () => api.get('/scanner/freshness', { timeout: FAST_API_TIMEOUT }),

  // 데이터 수집 진행률 조회 (빠른 조회)
  getCollectProgress: () => api.get('/scanner/collect-progress', { timeout: FAST_API_TIMEOUT }),

  // 데이터 수집 중지
  cancelCollect: () => api.post('/scanner/cancel-collect', null, { timeout: FAST_API_TIMEOUT }),
}

// 실시간 시세(토스) 연결 상태 API 서비스
export const realtimeApi = {
  // {status, last_trade_at, last_error, subscribed}
  getStatus: () => api.get('/realtime/status', { timeout: FAST_API_TIMEOUT }),
}

// Market Overview API 서비스
export const marketApi = {
  // KOSPI/KOSDAQ 지수 현황 조회
  getOverview: () => api.get('/market/overview', { timeout: 8000 }),
  // 지수 일별 차트 데이터 조회
  getIndexChart: (code, period = '3M') => api.get(`/market/index/${code}/chart`, { params: { period }, timeout: 10000 }),
  // 지수 분봉 조회
  getIndexIntraday: (code) => api.get(`/market/index/${code}/intraday`, { timeout: 10000 }),
}

// 단순화된 API 인터페이스
export const apiService = {
  getETFs: async () => {
    const response = await etfApi.getAll()
    return response.data
  },
  compareETFs: async (params) => {
    const response = await etfApi.compare(params)
    return response.data
  },
}

// 통합 API 객체 (편의를 위해 export)
export { api }

export default apiService

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, fireEvent } from '@testing-library/react'
import { renderWithProviders } from '../../test/utils'
import PortfolioHeatmap, { buildSparkPath, sessionPrevClose, formatChangeWithArrow, sparkSessionMarks } from './PortfolioHeatmap'
import { todayKst } from '../../utils/realtime'

// jsdom은 레이아웃이 없어 컨테이너 너비가 0으로 측정된다 — 격자가 그려지도록 고정 너비를 준다.
vi.mock('../../hooks/useContainerWidth', () => ({
  useContainerWidth: () => ({ containerRef: { current: null }, width: 1200 }),
}))

const mockNavigate = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return { ...actual, useNavigate: () => mockNavigate }
})

const etfs = [
  { ticker: '005930', name: '삼성전자' },
  { ticker: '000660', name: 'SK하이닉스' },
]

const batchSummary = {
  '005930': { latest_price: { close_price: 70000, daily_change_pct: 1.23 }, weekly_return: 2.5 },
  '000660': { latest_price: { close_price: 180000, daily_change_pct: -0.8 }, weekly_return: -1.2 },
}

describe('전체 현황 히트맵', () => {
  beforeEach(() => {
    mockNavigate.mockClear()
  })

  it('종목마다 셀을 그리고 등락률을 표시한다', () => {
    renderWithProviders(<PortfolioHeatmap etfs={etfs} batchSummary={batchSummary} />)

    expect(screen.getByText('(2종목)')).toBeInTheDocument()
    expect(screen.getByTestId('heatmap-cell-005930')).toBeInTheDocument()
    expect(screen.getByTestId('heatmap-cell-000660')).toBeInTheDocument()
    expect(screen.getByText('▲ 1.2%')).toBeInTheDocument()
    expect(screen.getByText('▼ 0.8%')).toBeInTheDocument()
  })

  it('머리줄에 상승·하락 종목 수와 색 범례를 표시한다', () => {
    renderWithProviders(<PortfolioHeatmap etfs={etfs} batchSummary={batchSummary} />)

    expect(screen.getByTestId('heatmap-breadth').textContent).toBe('▲ 상승 1·▼ 하락 1')
    expect(screen.getByTestId('heatmap-legend').textContent).toContain('초록 상승 · 빨강 하락')
  })

  it('셀을 클릭하면 종목 상세로 이동한다', () => {
    renderWithProviders(<PortfolioHeatmap etfs={etfs} batchSummary={batchSummary} />)

    fireEvent.click(screen.getByTestId('heatmap-cell-000660'))
    expect(mockNavigate).toHaveBeenCalledWith('/etf/000660')
  })

  it('셀을 우클릭하면 컨텍스트 메뉴 콜백을 호출한다', () => {
    const onContextMenu = vi.fn()
    renderWithProviders(
      <PortfolioHeatmap etfs={etfs} batchSummary={batchSummary} onContextMenu={onContextMenu} />
    )

    fireEvent.contextMenu(screen.getByTestId('heatmap-cell-005930'), { clientX: 10, clientY: 20 })
    expect(onContextMenu).toHaveBeenCalledWith(10, 20, '005930', '삼성전자')
  })

  it('요약 데이터가 없으면 렌더링하지 않는다', () => {
    const { container } = renderWithProviders(<PortfolioHeatmap etfs={etfs} batchSummary={null} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('미니그래프 전일 종가 기준선', () => {
  const today = todayKst() // 컴포넌트와 같은 KST 기준
  const intraday = { '005930': { date: today, data: [{ price: 70500 }, { price: 71000 }, { price: 70800 }] } }

  it('실시간 시세의 전일 종가(prev_close)로 가로 점선을 그리고 툴팁에 표시한다', () => {
    const quotes = { '005930': { last: 70800, prev_close: 70000, updated_at: `${today}T10:00:00+09:00` } }
    renderWithProviders(
      <PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} quotes={quotes} intradayByTicker={intraday} />
    )
    const line = screen.getByTestId('heatmap-prev-close-line')
    // 전일 종가(70,000)가 분봉 최저가보다 낮아 스케일 맨 아래 = 차트 높이(48)에 온다
    expect(Number(line.getAttribute('y1'))).toBeCloseTo(48)
    expect(line.getAttribute('y1')).toBe(line.getAttribute('y2'))
    expect(screen.getByTestId('heatmap-cell-005930').textContent).toContain('전일 종가: 70,000원')
  })

  it('실시간 시세가 없으면 일봉 등락률로 역산한 기준가를 쓴다', () => {
    const summary = {
      '005930': {
        latest_price: { date: today, close_price: 70800, daily_change_pct: 1.143 },
        prices: [{ date: today, close_price: 70800, daily_change_pct: 1.143 }],
        weekly_return: 2.5,
      },
    }
    renderWithProviders(
      <PortfolioHeatmap etfs={[etfs[0]]} batchSummary={summary} intradayByTicker={intraday} />
    )
    expect(screen.getByTestId('heatmap-prev-close-line')).toBeInTheDocument()
    expect(screen.getByTestId('heatmap-cell-005930').textContent).toContain('전일 종가: 70,000원')
  })

  it('전일 종가를 구할 수 없으면 기준선을 그리지 않는다', () => {
    renderWithProviders(
      <PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} intradayByTicker={intraday} />
    )
    expect(screen.queryByTestId('heatmap-prev-close-line')).not.toBeInTheDocument()
  })
})

describe('실시간 시세 적용 조건', () => {
  const today = todayKst()

  it('오늘 체결 시세면 현재가·등락률을 실시간 값으로 바꾼다', () => {
    const intraday = { '005930': { date: today, data: [{ price: 70500 }, { price: 70600 }] } }
    const quotes = { '005930': { last: 71400, prev_close: 70000, updated_at: `${today}T10:00:00+09:00` } }
    renderWithProviders(
      <PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} quotes={quotes} intradayByTicker={intraday} />
    )
    const text = screen.getByTestId('heatmap-cell-005930').textContent
    expect(text).toContain('종가: 71,400원')
    expect(text).toContain('일간: ▲ 2.0%')
  })

  it('지난 날짜의 시세는 섞지 않고 배치 값을 쓴다', () => {
    const quotes = { '005930': { last: 71400, prev_close: 70000, updated_at: '2020-01-02T15:30:00+09:00' } }
    renderWithProviders(<PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} quotes={quotes} />)
    const text = screen.getByTestId('heatmap-cell-005930').textContent
    expect(text).toContain('종가: 70,000원')
    expect(text).toContain('일간: ▲ 1.2%')
  })

  it('당일 체결이 없어 직전 거래일 분봉으로 폴백한 종목은 배치 값과 폴백 표시를 쓴다', () => {
    const intraday = { '005930': { date: '2020-01-02', data: [{ price: 69000 }, { price: 70000 }] } }
    const quotes = { '005930': { last: 70000, prev_close: 69000, updated_at: '2020-01-02T15:30:00+09:00' } }
    renderWithProviders(
      <PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} quotes={quotes} intradayByTicker={intraday} />
    )
    const text = screen.getByTestId('heatmap-cell-005930').textContent
    expect(text).toContain('종가: 70,000원')
    expect(text).toContain('일간: ▲ 1.2%')
    expect(text).toContain('당일 거래 없음')
  })

  it('장 시작 직후 오늘 분봉이 아직 없어도 값은 실시간으로 보여준다', () => {
    const intraday = { '005930': { date: '2020-01-02', data: [{ price: 69000 }, { price: 70000 }] } }
    const quotes = { '005930': { last: 71400, prev_close: 70000, updated_at: `${today}T09:00:05+09:00` } }
    renderWithProviders(
      <PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} quotes={quotes} intradayByTicker={intraday} />
    )
    expect(screen.getByTestId('heatmap-cell-005930').textContent).toContain('종가: 71,400원')
  })

  it('개장 전 NXT 체결이면 무거래 대신 개장 전(NXT)를 표시한다', () => {
    // 장 시작 전: 분봉은 직전 거래일 폴백이지만 NXT 프리마켓 체결은 있다
    const intraday = { '005930': { date: '2020-01-02', data: [{ price: 69000 }, { price: 70000 }] } }
    const quotes = { '005930': {
      last: 71400, prev_close: 70000, session: 'pre', regular_last: null,
      updated_at: `${today}T08:30:00+09:00`,
    } }
    renderWithProviders(
      <PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} quotes={quotes} intradayByTicker={intraday} />
    )
    expect(screen.getByTestId('heatmap-corner-label')).toHaveTextContent('개장 전(NXT)')
    expect(screen.getByTestId('heatmap-cell-005930').textContent).toContain('현재가: 71,400원 개장 전(NXT)')
  })

  it('NXT 체결이 없는 폴백 종목은 그대로 무거래를 표시한다', () => {
    const intraday = { '005930': { date: '2020-01-02', data: [{ price: 69000 }, { price: 70000 }] } }
    renderWithProviders(
      <PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} intradayByTicker={intraday} />
    )
    expect(screen.getByTestId('heatmap-corner-label')).toHaveTextContent('무거래')
  })
})

describe('formatChangeWithArrow', () => {
  it('방향 기호와 절댓값으로 표기하고 반올림 후 0이면 보합으로 본다', () => {
    expect(formatChangeWithArrow(2.04)).toBe('▲ 2.0%')
    expect(formatChangeWithArrow(-5.94)).toBe('▼ 5.9%')
    expect(formatChangeWithArrow(-0.04)).toBe('0.0%')
    expect(formatChangeWithArrow(null)).toBe('')
  })
})

describe('buildSparkPath / sessionPrevClose', () => {
  it('기준선을 스케일에 포함해 위·아래 어디든 차트 안에 둔다', () => {
    const above = buildSparkPath([100, 101, 102], 100, 40, 110)
    expect(above.baseY).toBeCloseTo(0)   // 최고가보다 높으면 맨 위
    const inside = buildSparkPath([100, 110], 100, 40, 105)
    expect(inside.baseY).toBeCloseTo(20) // 중간
    expect(buildSparkPath([100, 110], 100, 40, null).baseY).toBeNull()
  })

  it('세션 날짜 행이 없으면 그 이전 최근 종가로 폴백한다', () => {
    const prices = [
      { date: '2026-10-02', close_price: 105, daily_change_pct: 5 },
      { date: '2026-10-01', close_price: 100, daily_change_pct: 0 },
    ]
    expect(sessionPrevClose(prices, '2026-10-02')).toBeCloseTo(100)
    expect(sessionPrevClose(prices.slice(1), '2026-10-02')).toBe(100)
    expect(sessionPrevClose([], '2026-10-02')).toBeNull()
    expect(sessionPrevClose(prices, null)).toBeNull()
  })
})

describe('미니그래프 구간 경계 세로선', () => {
  it('개장 전 뒤 첫 정규장 점과 정규장 뒤 첫 애프터 점의 인덱스를 구한다', () => {
    expect(sparkSessionMarks(['08:01', '08:49', '09:00', '15:30', '15:40', '19:59'])).toEqual({ openIdx: 2, afterIdx: 4 })
    expect(sparkSessionMarks(['09:00', '12:00', '15:30'])).toEqual({ openIdx: null, afterIdx: null })   // 정규장만(ETF)
    expect(sparkSessionMarks(['08:01', '08:49'])).toEqual({ openIdx: null, afterIdx: null })           // 개장 전만
    expect(sparkSessionMarks(['09:00', '15:30', '16:10'])).toEqual({ openIdx: null, afterIdx: 2 })     // 애프터 실시간 점
    expect(sparkSessionMarks([])).toEqual({ openIdx: null, afterIdx: null })
  })

  const today = todayKst()
  const bar = (hhmm, price) => ({ datetime: `${today}T${hhmm}:00`, price })

  it('개장 전·애프터 구간이 있으면 경계마다 세로 점선을 긋는다(라벨 없음)', () => {
    const intraday = { '005930': { date: today, data: [bar('08:30', 70500), bar('09:00', 71000), bar('15:30', 70800), bar('15:40', 70900)] } }
    renderWithProviders(<PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} intradayByTicker={intraday} />)
    expect(screen.getAllByTestId('heatmap-session-line')).toHaveLength(2)
  })

  it('실시간 애프터 체결이 덧붙은 점에서 애프터 시작선을 긋는다', () => {
    const intraday = { '005930': { date: today, data: [bar('09:00', 71000), bar('15:30', 70800)] } }
    const quotes = { '005930': { last: 71200, prev_close: 70000, session: 'after', updated_at: `${today}T16:10:00+09:00` } }
    renderWithProviders(
      <PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} quotes={quotes} intradayByTicker={intraday} />
    )
    expect(screen.getAllByTestId('heatmap-session-line')).toHaveLength(1)
  })

  it('정규장만 있으면 세로선을 긋지 않는다', () => {
    const intraday = { '005930': { date: today, data: [bar('09:00', 71000), bar('15:30', 70800)] } }
    renderWithProviders(<PortfolioHeatmap etfs={[etfs[0]]} batchSummary={batchSummary} intradayByTicker={intraday} />)
    expect(screen.queryByTestId('heatmap-session-line')).not.toBeInTheDocument()
  })
})

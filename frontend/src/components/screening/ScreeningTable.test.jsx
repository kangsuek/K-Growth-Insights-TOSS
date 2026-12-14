import { describe, it, expect } from 'vitest'
import { screen, within } from '@testing-library/react'
import { renderWithProviders } from '../../test/utils'
import ScreeningTable, { isLateYtdBase, intradayTooltip } from './ScreeningTable'

const baseItem = {
  type: 'ETF', market: 'ETF', close_price: 10000, daily_change_pct: 1,
  volume: 1000, weekly_return: 1, monthly_return: 1, ytd_return: 5,
  foreign_net: 1, institutional_net: 1, is_registered: false,
}

describe('YTD 기준일 표기', () => {
  it('전년말 기준일은 감추고, 연중 상장 기준일만 표시한다', () => {
    const year = new Date().getFullYear()
    renderWithProviders(
      <ScreeningTable
        items={[
          { ...baseItem, ticker: '069500', name: '정상종목', ytd_base_date: `${year - 1}-12-30` },
          { ...baseItem, ticker: '0221V0', name: '신규상장', ytd_base_date: `${year}-07-21` },
        ]}
        total={2} page={1} pageSize={20}
        sortBy="weekly_return" sortDir="desc" onSort={() => {}} onPageChange={() => {}}
      />
    )

    const normalRow = screen.getByText('정상종목').closest('tr')
    const julRow = screen.getByText('신규상장').closest('tr')

    expect(within(normalRow).queryByText('12-30 ~')).not.toBeInTheDocument()
    expect(within(julRow).getByText('07-21 ~')).toBeInTheDocument()
  })
})

describe('추세 전환 배지', () => {
  it('macd_cross_signal·rsi_zone_entered 값에 따라 배지를 표시한다', () => {
    renderWithProviders(
      <ScreeningTable
        items={[
          { ...baseItem, ticker: '000001', name: '골든종목', macd_cross_signal: 'golden' },
          { ...baseItem, ticker: '000002', name: '데드종목', macd_cross_signal: 'dead' },
          { ...baseItem, ticker: '000003', name: '과매수종목', rsi_zone_entered: 'overbought' },
          { ...baseItem, ticker: '000004', name: '과매도종목', rsi_zone_entered: 'oversold' },
          { ...baseItem, ticker: '000005', name: '평범한종목' },
        ]}
        total={5} page={1} pageSize={20}
        sortBy="weekly_return" sortDir="desc" onSort={() => {}} onPageChange={() => {}}
      />
    )

    expect(within(screen.getByText('골든종목').closest('tr')).getByText('▲골든크로스')).toBeInTheDocument()
    expect(within(screen.getByText('데드종목').closest('tr')).getByText('▼데드크로스')).toBeInTheDocument()
    expect(within(screen.getByText('과매수종목').closest('tr')).getByText('RSI 과매수')).toBeInTheDocument()
    expect(within(screen.getByText('과매도종목').closest('tr')).getByText('RSI 과매도')).toBeInTheDocument()

    const plainRow = screen.getByText('평범한종목').closest('tr')
    expect(within(plainRow).queryByText(/골든크로스|데드크로스|RSI/)).not.toBeInTheDocument()
  })
})

describe('isLateYtdBase', () => {
  it('전년도 기준일이면 false — 네이버와 같은 정상 기준이라 덧붙이지 않는다', () => {
    // 하이픈·점 표기 모두 인식해야 한다 (백엔드는 하이픈으로 저장한다)
    expect(isLateYtdBase('2025-12-30', 2026)).toBe(false)
    expect(isLateYtdBase('2025.12.30', 2026)).toBe(false)
  })

  it('올해 기준일이면 true — 연중 상장 등은 기준일을 보여준다', () => {
    expect(isLateYtdBase('2026-01-02', 2026)).toBe(true)
    expect(isLateYtdBase('2026.03.15', 2026)).toBe(true)
    expect(isLateYtdBase('2026-07-21', 2026)).toBe(true)
  })

  it('기준일이 없으면 false', () => {
    expect(isLateYtdBase(null, 2026)).toBe(false)
    expect(isLateYtdBase(undefined, 2026)).toBe(false)
    expect(isLateYtdBase('', 2026)).toBe(false)
  })
})

describe('장중(시가 대비) 툴팁', () => {
  it('판정 근거를 줄바꿈으로 보여준다', () => {
    const text = intradayTooltip({
      intraday_return: 1.2, intraday_date: '2026-10-02', intraday_r2: 82.4,
      intraday_updated_at: '2026-10-02T13:09:24+09:00',
      intraday_mdd: -0.53, intraday_above_open: 91.2,
    })
    expect(text).toContain('2026-10-02 분봉 기준')
    expect(text).toContain('R²: 82%')
    expect(text).toContain('-0.53%')
    expect(text).toContain('시가 위 체류: 91%')
  })

  it('우하향이면 R²를 계산 불가로, 미수집이면 안내를 보여준다', () => {
    const updated = { intraday_updated_at: '2026-10-02T09:10:00+09:00' }
    expect(intradayTooltip({ ...updated, intraday_return: -0.5, intraday_r2: null })).toContain('우하향')
    expect(intradayTooltip({ intraday_return: null })).toContain('금일 추세 갱신')
    // 수집은 했지만 장 초반이라 분봉이 부족한 경우는 '미수집'과 구분한다
    expect(intradayTooltip({ ...updated, intraday_date: '2026-10-02', intraday_return: null }))
      .toContain('09:30 이후')
  })
})

describe('등락률 두 칸의 기준일 표시', () => {
  const renderTable = (changeDates) => renderWithProviders(
    <ScreeningTable
      items={[{ ...baseItem, ticker: '069500', name: '종목', live_change_pct: 1.2, prev_close_change: -0.5 }]}
      total={1} page={1} pageSize={20} changeDates={changeDates}
      sortBy="weekly_return" sortDir="desc" onSort={() => {}} onPageChange={() => {}}
    />
  )

  it('장중 수집이면 금일은 수집 시각, 전거래일은 전 거래일 종가를 표시한다', () => {
    renderTable({ session: '2026-12-14', prev: '2026-12-11', live_at: '2026-12-14T11:48:00+09:00', in_session: true })
    // 테스트 환경 시간대와 무관하게 형식만 확인한다.
    expect(screen.getByTestId('note-live_change_pct').textContent).toMatch(/^\d{2}\/\d{2} \d{2}:\d{2} 기준$/)
    expect(screen.getByTestId('note-prev_close_change').textContent).toBe('12/11 종가')
    expect(screen.getByText('전거래일 등락률')).toBeInTheDocument()
  })

  it('장 마감 후 수집이면 금일은 오늘 종가로 표시한다', () => {
    renderTable({ session: '2026-12-14', prev: '2026-12-11', live_at: '2026-12-14T16:10:00+09:00', in_session: false })
    expect(screen.getByTestId('note-live_change_pct').textContent).toBe('12/14 종가')
    expect(screen.getByTestId('note-prev_close_change').textContent).toBe('12/11 종가')
  })

  it('기준일 정보가 없으면 표시하지 않는다', () => {
    renderTable(undefined)
    expect(screen.queryByTestId('note-live_change_pct')).not.toBeInTheDocument()
    expect(screen.queryByTestId('note-prev_close_change')).not.toBeInTheDocument()
  })
})

describe('수급 기준일 표시', () => {
  const renderTable = (items, changeDates) => renderWithProviders(
    <ScreeningTable
      items={items}
      total={items.length} page={1} pageSize={20} changeDates={changeDates}
      sortBy="weekly_return" sortDir="desc" onSort={() => {}} onPageChange={() => {}}
    />
  )
  const dates = { session: '2026-12-14', prev: '2026-12-11', flow: '2026-12-14' }

  it('외국인·기관 헤더에 가장 최근 수급일을 표시한다', () => {
    renderTable([{ ...baseItem, ticker: 'A', name: 'A', flow_date: '2026-12-14' }], dates)
    expect(screen.getByTestId('note-foreign_net').textContent).toBe('12/14 수급')
    expect(screen.getByTestId('note-institutional_net').textContent).toBe('12/14 수급')
    // 헤더와 같은 날이면 셀에는 날짜를 붙이지 않는다
    expect(screen.queryByTestId('flow-date-foreign_net')).not.toBeInTheDocument()
  })

  it('헤더와 수급일이 다른 종목만 셀에 날짜를 붙인다', () => {
    renderTable([
      { ...baseItem, ticker: 'A', name: 'A', flow_date: '2026-12-14', metrics_date: '2026-12-14' },
      { ...baseItem, ticker: 'B', name: 'B', flow_date: '2026-12-11', metrics_date: '2026-12-14' },
    ], dates)
    const late = screen.getAllByTestId('flow-date-foreign_net')
    expect(late).toHaveLength(1)
    expect(late[0].textContent).toBe('12/11')
    expect(late[0].closest('td').getAttribute('title')).toContain('가격 기준일 12/14와 다름')
    expect(screen.getAllByTestId('flow-date-institutional_net')).toHaveLength(1)
  })
})

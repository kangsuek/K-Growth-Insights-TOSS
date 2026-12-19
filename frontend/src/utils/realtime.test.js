import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  todayKst,
  nowKstMinuteIso,
  isLiveToday,
  mergeLiveDailyCandle,
  liveWeeklyReturn,
  mergeLiveSparkline,
  quoteSessionLabel,
  regularLast,
  isIntradayRefreshWindow,
} from './realtime'

// 2026-10-02 10:30:15 KST (= 01:30:15 UTC)
const NOW = new Date('2026-10-02T01:30:15Z')

const liveQuote = (overrides = {}) => ({
  symbol: '000660',
  open: 1800,
  high: 1850,
  low: 1790,
  last: 1840,
  // 정규장 체결 — 오늘 봉·주간 수익률은 이 값(regular_last)으로 만든다
  regular_last: 1840,
  session: 'regular',
  prev_close: 1784,
  updated_at: '2026-10-02T10:30:14.100+09:00',
  ...overrides,
})

const todayRow = {
  date: '2026-10-02', open_price: 1795, high_price: 1830, low_price: 1785,
  close_price: 1820, volume: 1000, daily_change_pct: 2.02,
}
const prevRow = {
  date: '2026-09-30', open_price: 1780, high_price: 1800, low_price: 1770,
  close_price: 1784, volume: 900, daily_change_pct: 1.08,
}

describe('realtime 헬퍼', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('KST 기준 오늘 날짜와 이번 분을 만든다', () => {
    expect(todayKst()).toBe('2026-10-02')
    expect(nowKstMinuteIso()).toBe('2026-10-02T10:30:00')
  })

  it('오늘 체결로 갱신된 시세만 실시간으로 본다', () => {
    expect(isLiveToday(liveQuote())).toBe(true)
    expect(isLiveToday(liveQuote({ updated_at: '2026-09-30T15:30:00+09:00' }))).toBe(false)
    expect(isLiveToday(liveQuote({ updated_at: null }))).toBe(false)
    expect(isLiveToday(liveQuote({ last: null }))).toBe(false)
    expect(isLiveToday(undefined)).toBe(false)
  })

  describe('mergeLiveDailyCandle', () => {
    it('오늘 행이 있으면 실시간(정규장) 값으로 교체한다(거래량 유지)', () => {
      const merged = mergeLiveDailyCandle([todayRow, prevRow], liveQuote())
      expect(merged).toHaveLength(2)
      expect(merged[0]).toMatchObject({
        date: '2026-10-02',
        open_price: 1800,
        high_price: 1850,
        // DB 행 저가 1785는 NXT 프리마켓이 섞인 통합 값일 수 있어 정규장 저가 1790을 쓴다
        low_price: 1790,
        close_price: 1840,
        volume: 1000,
      })
      expect(merged[0].daily_change_pct).toBeCloseTo(((1840 - 1784) / 1784) * 100)
      expect(merged[1]).toBe(prevRow)
    })

    it('오늘 행이 없으면 allowAppend일 때만 오늘 봉을 붙인다', () => {
      expect(mergeLiveDailyCandle([prevRow], liveQuote())).toEqual([prevRow])

      const appended = mergeLiveDailyCandle([prevRow], liveQuote(), { allowAppend: true })
      expect(appended).toHaveLength(2)
      expect(appended[0]).toMatchObject({
        date: '2026-10-02', open_price: 1800, high_price: 1850, low_price: 1790,
        close_price: 1840, volume: null,
      })
      expect(appended[1]).toBe(prevRow)
    })

    it('전일 체결 시세는 섞지 않는다', () => {
      const rows = [prevRow]
      const stale = liveQuote({ updated_at: '2026-09-30T15:30:00+09:00' })
      expect(mergeLiveDailyCandle(rows, stale, { allowAppend: true })).toBe(rows)
    })

    it('시가·고가·저가·기준가가 없어도 현재가로 봉을 만든다', () => {
      const bare = liveQuote({ open: null, high: null, low: null, prev_close: null })
      const [row] = mergeLiveDailyCandle([], bare, { allowAppend: true })
      expect(row).toMatchObject({
        open_price: 1840, high_price: 1840, low_price: 1840, close_price: 1840, daily_change_pct: null,
      })
      const [replaced] = mergeLiveDailyCandle([todayRow], bare)
      expect(replaced.daily_change_pct).toBe(todayRow.daily_change_pct)
      expect(replaced.open_price).toBe(todayRow.open_price)
    })

    it('배열이 아니면 그대로 돌려준다', () => {
      expect(mergeLiveDailyCandle(undefined, liveQuote())).toBeUndefined()
      expect(mergeLiveDailyCandle(null, liveQuote())).toBeNull()
    })
  })

  describe('liveWeeklyReturn', () => {
    it('DB 최신 행이 오늘이면 현재가 기준으로 환산한다', () => {
      // DB 종가 1820 기준 +10% → 기준가 1654.5..., 현재가 1840이면 (1.1 × 1840/1820 − 1)
      const expected = (1.1 * (1840 / 1820) - 1) * 100
      expect(liveWeeklyReturn(10, todayRow, liveQuote())).toBeCloseTo(expected)
    })

    it('DB 최신 행이 전일이거나 오늘 시세가 없으면 원래 값을 쓴다', () => {
      expect(liveWeeklyReturn(10, prevRow, liveQuote())).toBe(10)
      expect(liveWeeklyReturn(10, todayRow, liveQuote({ updated_at: '2026-09-30T15:30:00+09:00' }))).toBe(10)
      expect(liveWeeklyReturn(10, todayRow, undefined)).toBe(10)
    })

    it('값이 없으면 그대로 둔다', () => {
      expect(liveWeeklyReturn(null, todayRow, liveQuote())).toBeNull()
      expect(liveWeeklyReturn(10, null, liveQuote())).toBe(10)
      expect(liveWeeklyReturn(10, { ...todayRow, close_price: null }, liveQuote())).toBe(10)
    })
  })

  describe('mergeLiveSparkline', () => {
    const bar = (hhmm, price) => ({ datetime: `2026-10-02T${hhmm}:00`, price })

    it('마지막 분봉이 마지막 체결과 같은 분이면 끝점을 현재가로 교체한다', () => {
      expect(mergeLiveSparkline([bar('10:29', 1830), bar('10:30', 1835)], liveQuote())).toEqual([1830, 1840])
    })

    it('마지막 체결이 더 나중 분이면 현재가를 새 점으로 덧붙인다', () => {
      expect(mergeLiveSparkline([bar('10:28', 1830), bar('10:29', 1835)], liveQuote())).toEqual([1830, 1835, 1840])
    })

    it('장 마감 뒤에는 마지막 체결 분이 마지막 분봉과 같아 점을 덧붙이지 않는다', () => {
      const closed = liveQuote({ updated_at: '2026-10-02T15:30:00.000+09:00' })
      expect(mergeLiveSparkline([bar('15:20', 1830), bar('15:30', 1838)], closed)).toEqual([1830, 1840])
    })

    it('datetime이 없으면 끝점을 교체한다', () => {
      expect(mergeLiveSparkline([{ price: 1830 }, { price: 1835 }], liveQuote())).toEqual([1830, 1840])
    })

    it('분봉이 없으면 현재가 한 점, 오늘 체결이 아니면 분봉 그대로', () => {
      expect(mergeLiveSparkline([], liveQuote())).toEqual([1840])
      expect(mergeLiveSparkline(undefined, liveQuote())).toEqual([1840])
      const stale = liveQuote({ updated_at: '2026-09-30T15:30:00+09:00' })
      expect(mergeLiveSparkline([bar('10:29', 1830)], stale)).toEqual([1830])
    })
  })

  describe('NXT 개장 전·애프터 체결', () => {
    // 개장 전: NXT 체결가만 있고 정규장 시가/고가/저가·체결가는 아직 없다
    const pre = liveQuote({
      session: 'pre', last: 1900, regular_last: null, open: null, high: null, low: null,
      updated_at: '2026-10-02T08:30:00.000+09:00',
    })
    // 애프터: 현재가는 애프터 체결가, 정규장 종가는 1840
    const after = liveQuote({ session: 'after', last: 1900, updated_at: '2026-10-02T16:10:00.000+09:00' })

    it('quoteSessionLabel은 개장 전/애프터 체결에만 라벨을 준다', () => {
      expect(quoteSessionLabel(pre)).toBe('개장 전(NXT)')
      expect(quoteSessionLabel(after)).toBe('애프터(NXT)')
      expect(quoteSessionLabel(liveQuote())).toBeNull()
      // 지난 날짜 시세는 라벨도 없다
      expect(quoteSessionLabel({ ...pre, updated_at: '2026-10-01T16:00:00+09:00' })).toBeNull()
    })

    it('regularLast는 정규장 체결가만 돌려준다', () => {
      expect(regularLast(pre)).toBeNull()
      expect(regularLast(after)).toBe(1840)
    })

    it('개장 전에는 오늘 봉을 만들거나 바꾸지 않는다', () => {
      expect(mergeLiveDailyCandle([prevRow], pre, { allowAppend: true })).toEqual([prevRow])
      expect(mergeLiveDailyCandle([todayRow, prevRow], pre)).toEqual([todayRow, prevRow])
    })

    it('애프터 체결은 오늘 봉 종가·주간 수익률에 쓰지 않는다', () => {
      const merged = mergeLiveDailyCandle([todayRow, prevRow], after)
      expect(merged[0].close_price).toBe(1840)
      expect(merged[0].high_price).toBe(1850)        // 애프터 1900이 고가로 들어가지 않는다
      expect(liveWeeklyReturn(10, todayRow, after)).toBeCloseTo((1.1 * (1840 / 1820) - 1) * 100, 5)
      expect(liveWeeklyReturn(10, todayRow, pre)).toBe(10)
    })

    it('스파크라인 끝점은 개장 전·애프터도 최신 체결가를 그 체결 분에 붙인다(셀 현재가와 같게)', () => {
      const regular = [{ datetime: '2026-10-02T15:29:00', price: 1835 }, { datetime: '2026-10-02T15:30:00', price: 1838 }]
      // 애프터 체결(16:10)이 마지막 분봉(15:30)보다 나중 → 새 점
      expect(mergeLiveSparkline(regular, after)).toEqual([1835, 1838, 1900])
      // 애프터 분봉이 같은 분까지 들어와 있으면 그 점을 최신가로 교체
      const withAfter = [...regular, { datetime: '2026-10-02T16:10:00', price: 1890 }]
      expect(mergeLiveSparkline(withAfter, after)).toEqual([1835, 1838, 1900])
      // 개장 전: 개장 전 분봉 끝에 이어 붙인다
      const preBars = [{ datetime: '2026-10-02T08:29:00', price: 1890 }]
      expect(mergeLiveSparkline(preBars, pre)).toEqual([1890, 1900])
      // 분봉이 체결보다 새로우면(09:00 분봉 vs 개장 전 체결) 건드리지 않는다
      expect(mergeLiveSparkline(regular, pre)).toEqual([1835, 1838])
    })
  })

  describe('isIntradayRefreshWindow', () => {
    const kst = (iso) => new Date(`${iso}+09:00`)
    it('평일 08:00~20:00(KST)만 참이다', () => {
      expect(isIntradayRefreshWindow(kst('2026-10-02T07:59:59'))).toBe(false)
      expect(isIntradayRefreshWindow(kst('2026-10-02T08:00:00'))).toBe(true)
      expect(isIntradayRefreshWindow(kst('2026-10-02T12:00:00'))).toBe(true)
      expect(isIntradayRefreshWindow(kst('2026-10-02T20:00:59'))).toBe(true)
      expect(isIntradayRefreshWindow(kst('2026-10-02T20:01:00'))).toBe(false)
    })
    it('주말은 거짓이다', () => {
      expect(isIntradayRefreshWindow(kst('2026-10-03T12:00:00'))).toBe(false)
    })
  })
})

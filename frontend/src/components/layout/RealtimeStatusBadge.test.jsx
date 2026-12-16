import { describe, it, expect } from 'vitest'
import { describeRealtimeStatus } from './RealtimeStatusBadge'
import { isKrxRegularSession, nxtExtendedSession, tradeSession } from '../../utils/realtime'

// 2026-11-20(금) KST 시각을 UTC Date로 만든다.
const kst = (hhmm) => new Date(`2026-11-20T${hhmm}:00+09:00`)

describe('isKrxRegularSession', () => {
  it('평일 09:00~15:30만 정규장으로 본다', () => {
    expect(isKrxRegularSession(kst('08:59'))).toBe(false)
    expect(isKrxRegularSession(kst('09:00'))).toBe(true)
    expect(isKrxRegularSession(kst('15:30'))).toBe(true)
    expect(isKrxRegularSession(kst('15:31'))).toBe(false)
    expect(isKrxRegularSession(new Date('2026-11-21T10:00:00+09:00'))).toBe(false) // 토요일
  })
})

describe('describeRealtimeStatus', () => {
  const now = kst('10:00')

  it('장중 최근 체결이 있으면 실시간(초록)', () => {
    const r = describeRealtimeStatus({ status: 'connected', last_trade_at: '2026-11-20T09:59:30+09:00' }, now)
    expect(r).toMatchObject({ tone: 'ok', label: '실시간' })
  })

  it('장중인데 2분 넘게 체결이 없으면 체결 지연', () => {
    const r = describeRealtimeStatus({ status: 'connected', last_trade_at: '2026-11-20T09:55:00+09:00' }, now)
    expect(r).toMatchObject({ tone: 'warn', label: '체결 지연' })
  })

  it('장중 연결 끊김은 빨강, 장 외에는 회색', () => {
    expect(describeRealtimeStatus({ status: 'disconnected' }, now)).toMatchObject({ tone: 'error', label: '실시간 끊김' })
    expect(describeRealtimeStatus({ status: 'disconnected' }, kst('20:00'))).toMatchObject({ tone: 'idle', label: '장 외' })
  })

  it('키 없음·인증 실패는 시간과 무관하게 빨강이고 설정으로 안내한다', () => {
    expect(describeRealtimeStatus({ status: 'no_credentials' }, kst('20:00'))).toMatchObject({ tone: 'error', label: '토스 키 없음', fixable: true })
    expect(describeRealtimeStatus({ status: 'auth_failed', last_error: '403' }, now)).toMatchObject({ tone: 'error', label: '토스 인증 실패', fixable: true })
  })
})

describe('tradeSession·nxtExtendedSession (백엔드 timeutil.trade_session과 같은 경계)', () => {
  const at = (hms, day = '20') => new Date(`2026-11-${day}T${hms}+09:00`)

  it('체결 구간: 09:00 전 pre, 09:00:00~15:30:59 regular, 그 뒤 after', () => {
    expect(tradeSession(at('08:59:59'))).toBe('pre')
    expect(tradeSession(at('09:00:00'))).toBe('regular')
    expect(tradeSession(at('15:30:59'))).toBe('regular')
    expect(tradeSession(at('15:31:00'))).toBe('after')
  })

  it('NXT 거래 시간대: 평일 08:00~09:00 pre, 15:31~20:00 after, 그 밖과 주말은 null', () => {
    expect(nxtExtendedSession(at('07:59:59'))).toBeNull()
    expect(nxtExtendedSession(at('08:00:00'))).toBe('pre')
    expect(nxtExtendedSession(at('08:59:59'))).toBe('pre')
    expect(nxtExtendedSession(at('10:00:00'))).toBeNull()
    expect(nxtExtendedSession(at('15:30:59'))).toBeNull()
    expect(nxtExtendedSession(at('15:31:00'))).toBe('after')
    expect(nxtExtendedSession(at('19:59:59'))).toBe('after')
    expect(nxtExtendedSession(at('20:00:00'))).toBeNull()
    expect(nxtExtendedSession(at('08:30:00', '21'))).toBeNull() // 토요일
  })
})

describe('describeRealtimeStatus — NXT 개장 전·애프터', () => {
  const connected = (lastTrade) => ({ status: 'connected', last_trade_at: lastTrade })

  it('08:40에 오늘 08:39 체결을 받고 있으면 개장 전(NXT)', () => {
    const r = describeRealtimeStatus(connected('2026-11-20T08:39:10.123+09:00'), kst('08:40'))
    expect(r).toMatchObject({ tone: 'idle', label: '개장 전(NXT)' })
    expect(r.detail).toContain('오늘 NXT 프리마켓 체결 있음')
    expect(r.detail).toContain('마지막 체결')
  })

  it('개장 전이라도 아직 오늘 체결이 없으면(없음·어제 체결) 장 외', () => {
    expect(describeRealtimeStatus(connected(null), kst('08:40'))).toMatchObject({ label: '장 외' })
    expect(describeRealtimeStatus(connected('2026-11-19T19:50:00+09:00'), kst('08:40'))).toMatchObject({ label: '장 외' })
  })

  it('16:10에 오늘 16:09 체결을 받고 있으면 애프터(NXT)', () => {
    const r = describeRealtimeStatus(connected('2026-11-20T16:09:00+09:00'), kst('16:10'))
    expect(r).toMatchObject({ tone: 'idle', label: '애프터(NXT)' })
    expect(r.detail).toContain('오늘 NXT 애프터마켓 체결 있음')
    expect(r.detail).toContain('마지막 체결')
  })

  it('15:31인데 마지막 체결이 정규장 종가(15:30:30)면 아직 장 외', () => {
    expect(describeRealtimeStatus(connected('2026-11-20T15:30:30+09:00'), kst('15:31'))).toMatchObject({ label: '장 외' })
  })

  it('거래가 없는 밤 20:00~아침 08:00과 주말은 장 외', () => {
    expect(describeRealtimeStatus(connected('2026-11-20T19:59:00+09:00'), kst('20:30'))).toMatchObject({ label: '장 외' })
    expect(describeRealtimeStatus(connected('2026-11-20T07:59:00+09:00'), kst('07:59'))).toMatchObject({ label: '장 외' })
    expect(describeRealtimeStatus(
      connected('2026-11-21T08:39:00+09:00'), new Date('2026-11-21T08:40:00+09:00'),
    )).toMatchObject({ label: '장 외' }) // 토요일
  })

  it('끊김 상태면 NXT 시간대라도 기존처럼 장 외', () => {
    expect(describeRealtimeStatus({ status: 'disconnected', last_trade_at: '2026-11-20T08:39:00+09:00' }, kst('08:40')))
      .toMatchObject({ tone: 'idle', label: '장 외' })
  })
})

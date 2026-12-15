import { describe, it, expect } from 'vitest'
import { DATE_STATUS, getDateStatus, partsToIso, splitIsoDate } from './dateInput'

const parts = (year, month, day) => ({ year, month, day })

describe('날짜 칸 판정', () => {
  it('세 칸이 모두 비면 empty', () => {
    expect(getDateStatus(parts('', '', ''))).toBe(DATE_STATUS.EMPTY)
  })

  it('연도 3자리·빈 칸이 있으면 incomplete', () => {
    expect(getDateStatus(parts('202', '12', '14'))).toBe(DATE_STATUS.INCOMPLETE)
    expect(getDateStatus(parts('2026', '12', ''))).toBe(DATE_STATUS.INCOMPLETE)
    expect(getDateStatus(parts('', '12', '14'))).toBe(DATE_STATUS.INCOMPLETE)
  })

  it('다 채웠지만 없는 날짜면 invalid', () => {
    expect(getDateStatus(parts('2026', '02', '30'))).toBe(DATE_STATUS.INVALID)
    expect(getDateStatus(parts('2026', '13', '01'))).toBe(DATE_STATUS.INVALID)
    expect(getDateStatus(parts('2026', '00', '10'))).toBe(DATE_STATUS.INVALID)
    expect(getDateStatus(parts('2025', '02', '29'))).toBe(DATE_STATUS.INVALID) // 평년
  })

  it('있는 날짜면 valid이고 ISO로 바뀐다(한 자리 월·일은 두 자리로)', () => {
    expect(getDateStatus(parts('2028', '02', '29'))).toBe(DATE_STATUS.VALID) // 윤년
    expect(partsToIso(parts('2026', '3', '5'))).toBe('2026-03-05')
    expect(partsToIso(parts('2026', '02', '30'))).toBe('')
  })

  it('ISO 문자열을 칸으로 나누고, 형식이 다르면 빈 칸', () => {
    expect(splitIsoDate('2026-12-14')).toEqual(parts('2026', '12', '14'))
    expect(splitIsoDate('')).toEqual(parts('', '', ''))
    expect(splitIsoDate('2026/12/14')).toEqual(parts('', '', ''))
  })
})

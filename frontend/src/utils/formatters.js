/**
 * 공통 포맷팅 유틸리티 (스크리닝, 테마, 추천 등에서 공유)
 *
 * 구현은 utils/format.js를 단일 소스로 삼아 재노출한다 (두 파일이 각자 수정되며
 * 어긋나는 것을 방지). 예전에는 formatPercent만 화살표(▲/▼)를 붙여 따로 뒀는데,
 * 부호(+/-)와 색상이 이미 방향을 말해 줘 화살표를 뺐고 그래서 구현이 같아졌다.
 */
import { formatNumber, formatPercent, getPriceChangeColor } from './format'

export { formatNumber, formatPercent }

export const getChangeColor = getPriceChangeColor

export function formatSignedNumber(num) {
  if (num == null) return '-'
  const sign = num > 0 ? '+' : ''
  return `${sign}${num.toLocaleString('ko-KR')}`
}

// 'YYYY-MM-DD' → 'MM/DD'(빈 값이면 빈 문자열)
export function formatMonthDay(iso) {
  return iso ? `${iso.slice(5, 7)}/${iso.slice(8, 10)}` : ''
}

// ISO 타임스탬프(예: "2026-07-20T16:10:00")를 "07/20 16:10" 형태로 표시
export function formatCollectedAt(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}/${dd} ${hh}:${mi}`
}

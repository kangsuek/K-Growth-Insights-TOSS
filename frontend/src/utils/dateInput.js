/**
 * 연·월·일 칸 입력(DateSegmentInput)용 날짜 판정·안내 문구.
 */

export const EMPTY_DATE_PARTS = { year: '', month: '', day: '' }

/** 날짜 칸 상태 */
export const DATE_STATUS = {
  EMPTY: 'empty', // 세 칸 모두 빔
  INCOMPLETE: 'incomplete', // 일부만 입력(예: 연도 3자리, 일 비어 있음)
  INVALID: 'invalid', // 다 채웠지만 없는 날짜(예: 2026-02-30, 13월)
  VALID: 'valid',
}

/**
 * 날짜 칸 바로 아래에 보이는 짧은 안내(좁은 칸에 들어가도록 짧게). 날짜 문제는 이 문구 한 곳에서만
 * 알린다(제출 시 폼 아래에 같은 내용을 다시 띄우지 않음). 빈 칸·정상은 문구 없음 — 날짜를 아예
 * 비운 경우는 폼의 '모두 입력' 안내가 맡는다.
 * 색(테두리)만으로는 이유를 알 수 없는 사용자·화면 낭독기를 위해 aria-describedby로 칸과 잇는다.
 */
export const DATE_STATUS_HINTS = {
  [DATE_STATUS.INCOMPLETE]: '연도 4자리·월·일을 모두 입력하세요',
  [DATE_STATUS.INVALID]: '없는 날짜입니다',
}

/** 'YYYY-MM-DD' → {year, month, day}. 형식이 다르면 빈 칸. */
export function splitIsoDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '')
  return m ? { year: m[1], month: m[2], day: m[3] } : EMPTY_DATE_PARTS
}

export const pad2 = (v) => (v.length === 1 ? `0${v}` : v)

function isComplete({ year, month, day }) {
  return year.length === 4 && month.length > 0 && day.length > 0
}

/** 세 칸이 실제로 있는 날짜면 'YYYY-MM-DD', 아니면 ''. */
export function partsToIso(parts) {
  if (!isComplete(parts)) return ''
  const y = Number(parts.year)
  const m = Number(parts.month)
  const d = Number(parts.day)
  const date = new Date(Date.UTC(y, m - 1, d))
  const valid = date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
  return valid ? `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}` : ''
}

/** 세 칸의 상태(DATE_STATUS 값). */
export function getDateStatus(parts) {
  if (!parts.year && !parts.month && !parts.day) return DATE_STATUS.EMPTY
  if (!isComplete(parts)) return DATE_STATUS.INCOMPLETE
  return partsToIso(parts) ? DATE_STATUS.VALID : DATE_STATUS.INVALID
}

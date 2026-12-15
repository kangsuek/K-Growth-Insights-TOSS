import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import PropTypes from 'prop-types'
import {
  DATE_STATUS,
  DATE_STATUS_HINTS,
  getDateStatus,
  pad2,
  partsToIso,
  splitIsoDate,
} from '../../utils/dateInput'

const SEGMENTS = [
  { key: 'year', suffix: '연', maxLength: 4, placeholder: 'YYYY', width: 'w-[4.5ch]' },
  { key: 'month', suffix: '월', maxLength: 2, placeholder: 'MM', width: 'w-[2.6ch]' },
  { key: 'day', suffix: '일', maxLength: 2, placeholder: 'DD', width: 'w-[2.6ch]' },
]

const BORDER_BY_STATE = {
  invalid: 'border-red-500 dark:border-red-400',
  incomplete: 'border-amber-500 dark:border-amber-400',
  normal: 'border-gray-300 dark:border-gray-600',
}

/**
 * 연·월·일을 각각의 칸에 입력하는 날짜 입력.
 *
 * 브라우저 기본 <input type="date">는 월을 두 자리 치면 일 칸으로 저절로 넘어가서,
 * 이어서 누른 Tab이 일 칸을 건너뛰고 달력 아이콘으로 간다(Chrome·Electron 실측).
 * 여기서는 자동으로 칸을 옮기지 않아 Tab 순서가 항상 연 → 월 → 일 → 다음 입력이다.
 * 달력 버튼은 Tab 순서에서 빼고(tabIndex -1) 마우스로만 쓴다 — 숨긴 date 입력의
 * showPicker()로 여는데, Chrome·Electron 33 모두 실제로 팝업이 열리는 것을 확인했다.
 *
 * 바깥 계약은 기본 날짜 입력과 같다: value는 'YYYY-MM-DD' 또는 '',
 * onChange는 세 칸이 실제로 있는 날짜일 때만 ISO 문자열을, 그 외에는 ''를 받는다.
 * onStatusChange는 칸 상태(utils/dateInput의 DATE_STATUS)가 바뀔 때마다 불린다 —
 * 부모가 '덜 입력'과 '없는 날짜'를 구분해 안내할 수 있게 한다.
 *
 * 없는 날짜는 바로, 덜 입력된 날짜는 입력 중에는 두고 칸을 벗어난 뒤 표시한다.
 * 테두리 색만으로는 이유를 알 수 없으므로 칸 아래에 보이는 안내 문구를 두고,
 * 칸 묶음과 각 칸에 aria-invalid·aria-describedby로 그 문구를 잇는다(화면 낭독기용).
 * 문구 자리는 aria-live로 항상 두어, 문구가 새로 나타나면 낭독기가 읽어 준다.
 *
 * ref로 revealProblem()을 연다: 부모가 제출을 막을 때 부르면, 아직 칸을 벗어나지 않은
 * 덜 입력 상태(예: 날짜 칸에서 Enter로 제출)도 문구를 드러내고 연도 칸으로 포커스를 옮긴다.
 * 날짜 문제는 이 칸 아래 문구 한 곳에서만 알리고, 폼 아래에 같은 내용을 되풀이하지 않기 위함이다.
 */
const DateSegmentInput = forwardRef(function DateSegmentInput(
  { value, onChange, onStatusChange, label, className = '' },
  ref
) {
  const [parts, setParts] = useState(() => splitIsoDate(value))
  // 날짜 칸 묶음에서 포커스가 한 번이라도 빠졌는지 — 입력 도중에는 '덜 입력' 표시를 하지 않는다.
  const [touched, setTouched] = useState(false)
  // 마지막으로 부모에게 알린 값. 입력 도중 ''가 내려와도 칸을 지우지 않고,
  // 부모가 다른 값으로 바꿨을 때(추가 후 초기화, 수정 행 진입)만 칸을 다시 채운다.
  const lastEmittedRef = useRef(value || '')
  const lastStatusRef = useRef(null)
  const pickerRef = useRef(null)
  const hintId = useId()
  const onStatusChangeRef = useRef(onStatusChange)
  onStatusChangeRef.current = onStatusChange
  const yearInputRef = useRef(null)

  useImperativeHandle(ref, () => ({
    revealProblem() {
      setTouched(true)
      yearInputRef.current?.focus()
    },
  }), [])

  const reportStatus = (nextParts) => {
    const status = getDateStatus(nextParts)
    if (status !== lastStatusRef.current) {
      lastStatusRef.current = status
      onStatusChangeRef.current?.(status)
    }
  }

  useEffect(() => {
    const next = value || ''
    if (next !== lastEmittedRef.current || lastStatusRef.current === null) {
      lastEmittedRef.current = next
      const nextParts = splitIsoDate(next)
      setParts(nextParts)
      setTouched(false)
      reportStatus(nextParts)
    }
    // reportStatus는 ref만 쓰므로 의존성에서 뺀다.
  }, [value])

  const update = (nextParts) => {
    setParts(nextParts)
    reportStatus(nextParts)
    const iso = partsToIso(nextParts)
    if (iso !== lastEmittedRef.current) {
      lastEmittedRef.current = iso
      onChange(iso)
    }
  }

  const handleSegmentChange = (key, maxLength) => (e) => {
    const digits = e.target.value.replace(/\D/g, '').slice(0, maxLength)
    update({ ...parts, [key]: digits })
  }

  // 월·일은 칸을 벗어날 때 한 자리를 두 자리로 맞춘다(3 → 03).
  const handleSegmentBlur = (key) => () => {
    if (key !== 'year' && parts[key].length === 1) {
      setParts((p) => ({ ...p, [key]: pad2(p[key]) }))
    }
  }

  // 포커스가 날짜 칸 묶음 밖으로 나갈 때만 '건드림'으로 본다(칸 사이 Tab 이동은 제외).
  const handleGroupBlur = (e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setTouched(true)
  }

  const openPicker = () => {
    try {
      pickerRef.current?.showPicker?.()
    } catch {
      // showPicker를 지원하지 않거나 막힌 환경에서는 칸 입력만 쓴다.
    }
  }

  const status = getDateStatus(parts)
  const shownProblem =
    status === DATE_STATUS.INVALID ? 'invalid'
      : status === DATE_STATUS.INCOMPLETE && touched ? 'incomplete'
        : null
  const hint = shownProblem ? DATE_STATUS_HINTS[status] : ''
  // 문제가 있을 때만 칸과 안내 문구를 잇는다(빈 문구를 설명으로 걸지 않는다).
  const a11yProblem = shownProblem
    ? { 'aria-invalid': true, 'aria-describedby': hintId }
    : {}

  return (
    <div>
      <div
        role="group"
        aria-label={label}
        {...a11yProblem}
        data-status={shownProblem || undefined}
        onBlur={handleGroupBlur}
        className={`relative flex items-center gap-0.5 border rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 focus-within:ring-2 focus-within:ring-primary-500 ${
          BORDER_BY_STATE[shownProblem || 'normal']
        } ${className}`}
      >
        {SEGMENTS.map(({ key, suffix, maxLength, placeholder, width }, i) => (
          <span key={key} className="flex items-center">
            <input
              ref={key === 'year' ? yearInputRef : undefined}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              aria-label={`${label} ${suffix}`}
              maxLength={maxLength}
              placeholder={placeholder}
              value={parts[key]}
              onChange={handleSegmentChange(key, maxLength)}
              onBlur={handleSegmentBlur(key)}
              {...a11yProblem}
              className={`${width} p-0 bg-transparent border-0 outline-none focus:ring-0 text-center placeholder-gray-400 dark:placeholder-gray-500`}
            />
            {i < SEGMENTS.length - 1 && <span className="text-gray-400 dark:text-gray-500">.</span>}
          </span>
        ))}
        <button
          type="button"
          tabIndex={-1}
          onClick={openPicker}
          aria-label={`${label} 달력에서 선택`}
          className="ml-auto pl-1 text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
          </svg>
        </button>
        {/* 달력 팝업 전용. 화면·Tab 순서·보조기기에서 모두 숨긴다. */}
        <input
          ref={pickerRef}
          type="date"
          tabIndex={-1}
          aria-hidden="true"
          value={partsToIso(parts)}
          onChange={(e) => update(splitIsoDate(e.target.value))}
          className="absolute left-0 bottom-0 w-0 h-0 opacity-0 pointer-events-none"
        />
      </div>
      <p
        id={hintId}
        aria-live="polite"
        className={hint ? `mt-1 text-xs leading-snug ${
          shownProblem === 'invalid' ? 'text-red-600 dark:text-red-400' : 'text-amber-700 dark:text-amber-400'
        }` : ''}
      >
        {hint}
      </p>
    </div>
  )
})

export default DateSegmentInput

DateSegmentInput.propTypes = {
  value: PropTypes.string,
  onChange: PropTypes.func.isRequired,
  onStatusChange: PropTypes.func,
  label: PropTypes.string.isRequired,
  className: PropTypes.string,
}

import PropTypes from 'prop-types'
import { quoteSessionLabel } from '../../utils/realtime'

/**
 * 현재가가 NXT 개장 전·애프터 체결이면 현재가 옆에 붙이는 작은 배지.
 * 정규장 체결이거나 오늘 시세가 아니면 아무것도 그리지 않는다.
 */
export default function SessionBadge({ quote, className = '' }) {
  const label = quoteSessionLabel(quote)
  if (!label) return null
  return (
    <span
      className={`inline-block align-middle whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium leading-none bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300 ${className}`}
      data-testid="session-badge"
      title="정규장(09:00~15:30) 밖 NXT 체결가입니다. 시가·고가·저가와 오늘 봉은 정규장 체결로만 계산합니다."
    >
      {label}
    </span>
  )
}

SessionBadge.propTypes = {
  quote: PropTypes.object,
  className: PropTypes.string,
}

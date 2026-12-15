import PropTypes from 'prop-types'
import { formatPrice, formatPercent, getPriceChangeColor } from '../../utils/format'

/**
 * 포트폴리오 요약 카드
 */
export default function PortfolioSummaryCards({ summary, investedCount, trackingCount }) {
  // 네 카드의 배경을 하나로 통일한다(예전엔 첫 카드만 회색, 나머지는 파랑·빨강 배경이라 줄이 어긋나 보였다).
  // 손익의 방향은 값 글자색(빨강 상승·파랑 하락)으로만 보여 준다.
  const cards = [
    {
      label: '총 투자금액',
      value: formatPrice(summary.totalInvestment),
      color: 'text-gray-900 dark:text-gray-100',
    },
    {
      label: '총 평가금액',
      value: formatPrice(summary.totalValuation),
      color: 'text-gray-900 dark:text-gray-100',
    },
    {
      label: '총 손익',
      value: `${summary.totalProfitLoss >= 0 ? '+' : ''}${formatPrice(summary.totalProfitLoss)}`,
      color: getPriceChangeColor(summary.totalProfitLoss),
    },
    {
      label: '총 수익률',
      value: formatPercent(summary.totalReturnPct),
      color: getPriceChangeColor(summary.totalReturnPct),
    },
  ]

  return (
    <div className="mb-6">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {cards.map((card) => (
          <div
            key={card.label}
            className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg p-4 shadow-sm transition-colors"
          >
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-1">{card.label}</p>
            <p className={`text-xl font-bold ${card.color}`}>{card.value}</p>
          </div>
        ))}
      </div>
      <div className="mt-3 flex gap-4 text-sm text-gray-500 dark:text-gray-400">
        <span>투자 종목: <span className="font-semibold text-gray-700 dark:text-gray-300">{investedCount}개</span></span>
        <span>관찰 종목: <span className="font-semibold text-gray-700 dark:text-gray-300">{trackingCount}개</span></span>
      </div>
    </div>
  )
}

PortfolioSummaryCards.propTypes = {
  summary: PropTypes.shape({
    totalInvestment: PropTypes.number.isRequired,
    totalValuation: PropTypes.number.isRequired,
    totalProfitLoss: PropTypes.number.isRequired,
    totalReturnPct: PropTypes.number.isRequired,
  }).isRequired,
  investedCount: PropTypes.number.isRequired,
  trackingCount: PropTypes.number.isRequired,
}

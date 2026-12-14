import { Link, useNavigate } from 'react-router-dom'
import { formatNumber, formatSignedNumber, formatPercent, getChangeColor, formatCollectedAt, formatMonthDay } from '../../utils/formatters'
import { getSignalBadges } from '../../utils/signalBadges'

/**
 * YTD 기준일이 전년도 마지막 거래일이 아닐 때만 true.
 *
 * 네이버증권과 같은 기준이라 정상 종목의 YTD 기준일은 전년도 날짜(예: 2025-12-30)다.
 * 연중 상장처럼 전년도 시세가 없어 기준일이 **올해**로 잡힌 종목만 기준일을 덧붙인다.
 * 기준일 표기는 '2026-07-21'·'2026.07.21' 둘 다 들어올 수 있어 구분자를 맞춰 비교한다.
 */
export function isLateYtdBase(baseDate, year = new Date().getFullYear()) {
  if (!baseDate) return false
  return baseDate.replace(/\./g, '-').startsWith(`${year}-`)
}

/**
 * '장중(시가 대비)' 셀 툴팁: 금일 지속 상승 판정에 쓰는 장중 추세 지표.
 * 수집 전(intraday_updated_at 없음)과 분봉 30개 미만(수집했지만 판정 불가)을 구분해 안내한다.
 */
export function intradayTooltip(item) {
  if (!item.intraday_updated_at) return '금일 추세 미수집(금일 추세 갱신을 누르세요)'
  if (item.intraday_return == null) {
    return `${item.intraday_date || ''} 분봉 30개 미만 — 정규장 09:30 이후 판정됩니다`
  }
  const fmt = (v, digits = 1) => (v == null ? '-' : `${v.toFixed(digits)}%`)
  return [
    `${item.intraday_date || ''} 분봉 기준`,
    `추세선 R²: ${item.intraday_r2 == null ? '우하향/계산 불가' : fmt(item.intraday_r2, 0)}`,
    `장중 고점 대비 낙폭: ${fmt(item.intraday_mdd, 2)}`,
    `시가 위 체류: ${fmt(item.intraday_above_open, 0)}`,
  ].join('\n')
}

const mmdd = formatMonthDay

/**
 * 등락률 두 칸의 헤더 보조 문구(어느 날 값인지).
 *
 * - 금일 등락률: 마지막 종목 목록 수집이 장중이면 그 시각("12/14 11:48 기준"),
 *   장 밖이면 그 세션의 종가("12/14 종가") — 장 마감 후 수집이면 오늘 종가 등락률이다.
 * - 전거래일 등락률: 금일 칸 세션의 바로 전 거래일 종가("12/11 종가").
 * - 외국인·기관: 가장 최근 수급일("12/11 수급"). 종목별로 다르면 셀에 따로 붙인다.
 */
export function changeHeaderNote(key, changeDates) {
  if (!changeDates) return null
  if (key === 'live_change_pct') {
    if (!changeDates.live_at) return null
    return changeDates.in_session
      ? `${formatCollectedAt(changeDates.live_at)} 기준`
      : `${mmdd(changeDates.session)} 종가`
  }
  if (key === 'prev_close_change') return changeDates.prev ? `${mmdd(changeDates.prev)} 종가` : null
  if (key === 'foreign_net' || key === 'institutional_net') {
    return changeDates.flow ? `${mmdd(changeDates.flow)} 수급` : null
  }
  return null
}

/** 이 종목의 수급일이 헤더(가장 최근 수급일)와 다른지 — 값이 있는 종목만 본다. */
export function isOffFlowDate(item, changeDates) {
  return Boolean(item.flow_date && changeDates?.flow && item.flow_date !== changeDates.flow)
}

function flowDateTooltip(item) {
  const base = item.metrics_date && item.metrics_date !== item.flow_date
    ? ` — 가격 기준일 ${mmdd(item.metrics_date)}와 다름(해당일 수급 미발표)`
    : ''
  return `${mmdd(item.flow_date)} 수급${base}`
}

export const COLUMNS = [
  { key: 'name', label: '종목명', sortable: true },
  { key: 'live_change_pct', label: '금일 등락률', sortable: true, align: 'right' },
  { key: 'intraday_return', label: '장중(시가 대비)', sortable: true, align: 'right' },
  { key: 'prev_close_change', label: '전거래일 등락률', sortable: true, align: 'right' },
  { key: 'volume', label: '거래량', sortable: true, align: 'right' },
  { key: 'weekly_return', label: '주간', sortable: true, align: 'right' },
  { key: 'monthly_return', label: '월간', sortable: true, align: 'right' },
  { key: 'ytd_return', label: '연간(YTD)', sortable: true, align: 'right' },
  { key: 'foreign_net', label: '외국인(주)', sortable: true, align: 'right' },
  { key: 'institutional_net', label: '기관(주)', sortable: true, align: 'right' },
]

function SortIcon({ column, sortBy, sortDir }) {
  if (sortBy !== column) {
    return <span className="text-gray-300 dark:text-gray-600 ml-0.5">↕</span>
  }
  return <span className="text-primary-500 ml-0.5">{sortDir === 'asc' ? '▲' : '▼'}</span>
}

export default function ScreeningTable({ items, total, page, pageSize, sortBy, sortDir, changeDates, onSort, onPageChange }) {
  const navigate = useNavigate()

  const totalPages = Math.ceil(total / pageSize)

  if (!items || items.length === 0) {
    return (
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm p-8 text-center transition-colors">
        <p className="text-gray-500 dark:text-gray-400">검색 결과가 없습니다. 필터를 조정해보세요.</p>
      </div>
    )
  }

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm overflow-hidden transition-colors">
      {/* 테이블 */}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 dark:border-gray-700 bg-gray-100 dark:bg-gray-900">
              {COLUMNS.map((col) => (
                <th
                  key={col.key}
                  className={`px-3 py-2.5 text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider ${col.align === 'right' ? 'text-right' : 'text-left'} ${col.sortable ? 'cursor-pointer hover:text-gray-700 dark:hover:text-gray-200 select-none' : ''}`}
                  onClick={() => col.sortable && onSort(col.key)}
                  onKeyDown={(e) => col.sortable && (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onSort(col.key))}
                  tabIndex={col.sortable ? 0 : undefined}
                  role={col.sortable ? 'button' : undefined}
                  aria-sort={col.sortable && sortBy === col.key ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
                >
                  <span className="inline-flex items-center gap-0.5">
                    {col.label}
                    {col.sortable && <SortIcon column={col.key} sortBy={sortBy} sortDir={sortDir} />}
                  </span>
                  {/* 등락률 두 칸은 어느 날 값인지 밝힌다(금일=수집 세션, 전거래일=그 전 거래일) */}
                  {changeHeaderNote(col.key, changeDates) && (
                    <span className="block text-[10px] font-normal normal-case tracking-normal text-gray-400 dark:text-gray-500" data-testid={`note-${col.key}`}>
                      {changeHeaderNote(col.key, changeDates)}
                    </span>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
            {items.map((item) => (
              <tr key={item.ticker} className="transition-colors">
                {/* 종목명 */}
                <td className="px-3 py-2.5">
                  <div>
                    <div className="flex items-center gap-1.5">
                      {item.is_registered ? (
                        <Link
                          to={`/etf/${item.ticker}`}
                          className="text-sm font-medium text-primary-600 dark:text-primary-400 hover:underline transition-colors"
                        >
                          {item.name}
                        </Link>
                      ) : (
                        <button
                          onClick={() => navigate('/settings', {
                            state: {
                              addStock: {
                                ticker: item.ticker,
                                name: item.name,
                                type: item.type,
                                theme: item.sector || '',
                              },
                            },
                          })}
                          className="text-sm font-medium text-gray-900 dark:text-gray-100 hover:text-primary-600 dark:hover:text-primary-400 transition-colors text-left"
                        >
                          {item.name}
                        </button>
                      )}
                      {item.market && (
                        <span className={`inline-block px-1 py-0.5 text-xs rounded font-medium flex-shrink-0 ${
                          item.market === 'ETF'
                            ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300'
                            : item.market === 'KOSPI'
                            ? 'bg-orange-100 dark:bg-orange-900/40 text-orange-700 dark:text-orange-300'
                            : 'bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300'
                        }`}>
                          {item.market}
                        </span>
                      )}
                      {getSignalBadges(item).map((badge) => (
                        <span
                          key={badge.key}
                          className={`inline-block px-1 py-0.5 text-xs rounded font-medium flex-shrink-0 ${badge.className}`}
                        >
                          {badge.text}
                        </span>
                      ))}
                    </div>
                    <p className="text-xs text-gray-400 dark:text-gray-500">{item.ticker}</p>
                  </div>
                </td>
                {/* 금일 등락률 — 마지막 종목 목록 수집 시점(장 마감 후면 오늘 종가) */}
                <td className={`px-3 py-2.5 text-right font-medium tabular-nums ${getChangeColor(item.live_change_pct)}`}>
                  {formatPercent(item.live_change_pct)}
                </td>
                {/* 장중(시가 대비) — 툴팁에 '금일 지속 상승' 판정 근거(추세선·낙폭·시가 위 체류) */}
                <td
                  className={`px-3 py-2.5 text-right font-medium tabular-nums ${getChangeColor(item.intraday_return)}`}
                  title={intradayTooltip(item)}
                >
                  {formatPercent(item.intraday_return)}
                </td>
                {/* 전거래일 등락률 — 금일 칸 세션의 바로 전 거래일 종가 기준 */}
                <td className={`px-3 py-2.5 text-right font-medium tabular-nums ${getChangeColor(item.prev_close_change)}`}>
                  {formatPercent(item.prev_close_change)}
                </td>
                {/* 거래량 */}
                <td className="px-3 py-2.5 text-right text-gray-600 dark:text-gray-400 tabular-nums">
                  {formatNumber(item.volume)}
                </td>
                {/* 주간수익률 */}
                <td className={`px-3 py-2.5 text-right font-medium tabular-nums ${getChangeColor(item.weekly_return)}`}>
                  {formatPercent(item.weekly_return)}
                </td>
                {/* 월간수익률 */}
                <td className={`px-3 py-2.5 text-right font-medium tabular-nums ${getChangeColor(item.monthly_return)}`}>
                  {formatPercent(item.monthly_return)}
                </td>
                {/* 연간수익률 */}
                <td className={`px-3 py-2.5 text-right font-medium tabular-nums ${getChangeColor(item.ytd_return)}`}>
                  <div className="flex flex-col items-end">
                    <span>{formatPercent(item.ytd_return)}</span>
                    {isLateYtdBase(item.ytd_base_date) && (
                      <span className="text-xs text-gray-400 dark:text-gray-500 font-normal">
                        {item.ytd_base_date.slice(5)} ~
                      </span>
                    )}
                  </div>
                </td>
                {/* 외국인·기관 — 수급일이 헤더 날짜와 다른 종목만 날짜를 덧붙인다 */}
                {['foreign_net', 'institutional_net'].map((key) => {
                  const lateFlow = isOffFlowDate(item, changeDates)
                  return (
                    <td
                      key={key}
                      className={`px-3 py-2.5 text-right tabular-nums ${getChangeColor(item[key])}`}
                      title={lateFlow ? flowDateTooltip(item) : undefined}
                    >
                      {formatSignedNumber(item[key])}
                      {lateFlow && (
                        <span className="block text-[10px] text-gray-400 dark:text-gray-500" data-testid={`flow-date-${key}`}>
                          {mmdd(item.flow_date)}
                        </span>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 페이지네이션 */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between px-4 py-3 border-t border-gray-200 dark:border-gray-700">
          <p className="text-sm text-gray-500 dark:text-gray-400">
            총 {total.toLocaleString('ko-KR')}개 중 {(page - 1) * pageSize + 1}-{Math.min(page * pageSize, total)}
          </p>
          <div className="flex items-center gap-1">
            <button
              onClick={() => onPageChange(page - 1)}
              disabled={page <= 1}
              className="px-2.5 py-1 text-sm rounded border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              이전
            </button>
            {Array.from({ length: Math.min(totalPages, 5) }, (_, i) => {
              let pageNum
              if (totalPages <= 5) {
                pageNum = i + 1
              } else if (page <= 3) {
                pageNum = i + 1
              } else if (page >= totalPages - 2) {
                pageNum = totalPages - 4 + i
              } else {
                pageNum = page - 2 + i
              }
              return (
                <button
                  key={pageNum}
                  onClick={() => onPageChange(pageNum)}
                  className={`px-2.5 py-1 text-sm rounded border transition-colors ${
                    page === pageNum
                      ? 'bg-primary-500 text-white border-primary-500'
                      : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
                  }`}
                >
                  {pageNum}
                </button>
              )
            })}
            <button
              onClick={() => onPageChange(page + 1)}
              disabled={page >= totalPages}
              className="px-2.5 py-1 text-sm rounded border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              다음
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

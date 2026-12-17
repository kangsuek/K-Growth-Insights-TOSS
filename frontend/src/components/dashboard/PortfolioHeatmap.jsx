import { useMemo, useCallback, useId, useRef, useState, memo } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  DragOverlay,
} from '@dnd-kit/core'
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  rectSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import PropTypes from 'prop-types'
import { useContainerWidth } from '../../hooks/useContainerWidth'
import { isLiveToday, liveWeeklyReturn, mergeLiveSparkline, quoteSessionLabel, todayKst } from '../../utils/realtime'

/**
 * 일간 변동률에 따른 셀 배경색
 * @param {number} changePct - 일간 변동률 (%)
 * @returns {string} hex color
 */
const getChangeColor = (changePct) => {
  if (changePct == null || isNaN(changePct)) return '#9ca3af'
  if (changePct >= 3) return '#15803d'
  if (changePct >= 1.5) return '#16a34a'
  if (changePct >= 0.5) return '#22c55e'
  if (changePct >= 0) return '#86efac'
  if (changePct >= -0.5) return '#fca5a5'
  if (changePct >= -1.5) return '#ef4444'
  if (changePct >= -3) return '#dc2626'
  return '#991b1b'
}

/**
 * 등락률을 방향 기호와 함께 표기한다(예: ▲ 2.1%, ▼ 5.9%).
 * 이 히트맵은 상승 초록·하락 빨강(미국식)이라, 빨강을 상승으로 읽는 한국식 습관과
 * 엇갈려 하락장에서 반대로 읽히기 쉽다. 색과 별개로 기호로 방향을 한 번 더 보여준다.
 * @param {number} changePct - 일간 변동률 (%)
 * @returns {string}
 */
export const formatChangeWithArrow = (changePct) => {
  if (changePct == null || isNaN(changePct)) return ''
  const rounded = Number(changePct.toFixed(1))
  if (rounded > 0) return `▲ ${rounded.toFixed(1)}%`
  if (rounded < 0) return `▼ ${Math.abs(rounded).toFixed(1)}%`
  return '0.0%'
}

// 범례 색칩: 배경색 단계(getChangeColor)의 대표값을 하락→상승 순으로 나열한다.
const LEGEND_STEPS = [-4, -2, -1, -0.25, 0.25, 1, 2, 4]

/**
 * 히트맵 머리줄의 상승·하락 요약과 색 범례.
 * 셀 색을 보기 전에 시장 방향을 숫자로 먼저 읽게 하고, 색의 뜻(초록 상승·빨강 하락)을 명시한다.
 */
const HeatmapLegend = ({ items }) => {
  const up = items.filter((it) => Number(it.changePct.toFixed(1)) > 0).length
  const down = items.filter((it) => Number(it.changePct.toFixed(1)) < 0).length
  const flat = items.length - up - down
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 ml-auto text-xs font-normal" data-testid="heatmap-legend">
      <span className="text-gray-600 dark:text-gray-300" data-testid="heatmap-breadth">
        <span className="font-semibold" style={{ color: '#16a34a' }}>▲ 상승 {up}</span>
        <span className="mx-1 text-gray-400">·</span>
        <span className="font-semibold" style={{ color: '#dc2626' }}>▼ 하락 {down}</span>
        {flat > 0 && (
          <>
            <span className="mx-1 text-gray-400">·</span>
            <span>보합 {flat}</span>
          </>
        )}
      </span>
      <span className="flex items-center gap-1 text-gray-500 dark:text-gray-400">
        <span>하락</span>
        <span className="flex h-2.5 rounded-sm overflow-hidden" aria-hidden="true">
          {LEGEND_STEPS.map((v) => (
            <span key={v} className="w-3" style={{ backgroundColor: getChangeColor(v) }} />
          ))}
        </span>
        <span>상승</span>
        <span className="ml-1">(초록 상승 · 빨강 하락)</span>
      </span>
    </div>
  )
}

HeatmapLegend.propTypes = {
  items: PropTypes.arrayOf(PropTypes.shape({ changePct: PropTypes.number })).isRequired,
}

/**
 * 배경색 대비 텍스트 색상
 * @param {number} changePct - 일간 변동률 (%)
 * @returns {string} hex color
 */
const getTextColor = (changePct) => {
  if (changePct == null || isNaN(changePct)) return '#374151'
  if (Math.abs(changePct) < 0.5) return '#1f2937'
  return '#ffffff'
}

/**
 * 가격 포맷 (한국 원화)
 * @param {number} price
 * @returns {string}
 */
const formatPrice = (price) => {
  if (!price) return ''
  return price.toLocaleString('ko-KR')
}

/**
 * 분봉 세션(day)의 전일 종가(기준가)를 최신순 일봉에서 구한다. 없으면 null.
 *
 * 그날 행이 있으면 close / (1 + 등락률/100)로 KRX 기준가를 역산한다 — 배당락 등으로
 * 기준가가 전일 단순 종가와 다를 수 있어서다(백엔드 realtime._load_today_base,
 * PriceTable.buildPrevCloseMap과 같은 방식). 그날 행이 없으면 그 이전 최근 종가를 쓴다.
 * @param {Array} pricesDesc - [{date, close_price, daily_change_pct}] 최신순
 * @param {string} day - 분봉 세션 날짜(YYYY-MM-DD)
 */
export const sessionPrevClose = (pricesDesc, day) => {
  if (!Array.isArray(pricesDesc) || !day) return null
  const row = pricesDesc.find((p) => p.date === day)
  if (row?.close_price && row.daily_change_pct != null && row.daily_change_pct !== -100) {
    return row.close_price / (1 + row.daily_change_pct / 100)
  }
  const before = pricesDesc.find((p) => p.date < day && p.close_price)
  return before ? before.close_price : null
}

// 스파크라인 path 길이를 제한하기 위한 최대 표시 포인트 수
const MAX_SPARK_POINTS = 40

/**
 * 가격 배열 → 스파크라인 SVG path(d) 문자열(라인 + 면적 채움 + 마지막 점 좌표).
 * 포인트가 많으면 균등 간격으로 다운샘플링한다.
 *
 * baseline(전일 종가)이 있으면 세로 스케일에 포함해 기준선 y(baseY)도 돌려준다 —
 * 갭상승·갭하락으로 하루 종일 전일 종가와 떨어져 있던 종목도 기준선이 차트 밖으로
 * 밀려나지 않게 하기 위함이다.
 * @param {number[]} prices
 * @param {number} w - 사용 가능한 너비(px)
 * @param {number} h - 사용 가능한 높이(px)
 * @param {number|null} [baseline] - 기준선 가격(전일 종가)
 */
export const buildSparkPath = (prices, w, h, baseline = null) => {
  if (!prices || prices.length < 2 || w <= 0 || h <= 0) return null
  let pts = prices
  if (pts.length > MAX_SPARK_POINTS) {
    const step = (pts.length - 1) / (MAX_SPARK_POINTS - 1)
    pts = Array.from({ length: MAX_SPARK_POINTS }, (_, i) => pts[Math.round(i * step)])
  }
  const hasBaseline = baseline != null && Number.isFinite(baseline) && baseline > 0
  const scaled = hasBaseline ? [...pts, baseline] : pts
  const min = Math.min(...scaled)
  const max = Math.max(...scaled)
  const range = max - min || 1
  const toY = (p) => h - ((p - min) / range) * h
  const stepX = w / (pts.length - 1)
  const coords = pts.map((p, i) => [i * stepX, toY(p)])
  const linePath = coords
    .map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`)
    .join(' ')
  const areaPath = `${linePath} L${w.toFixed(1)},${h.toFixed(1)} L0,${h.toFixed(1)} Z`
  const [dotX, dotY] = coords[coords.length - 1]
  return { linePath, areaPath, dotX, dotY, baseY: hasBaseline ? toY(baseline) : null }
}

/**
 * 미니그래프 점마다의 분 시각(HH:MM)으로 구간 경계 인덱스를 구한다(상세 분봉 차트와 같은 규칙).
 * - openIdx: 개장 전(09:00 이전) 점 뒤에 오는 첫 정규장(09:00~) 점 = 개장 시작
 * - afterIdx: 정규장(09:00~15:30) 점 뒤에 오는 첫 애프터(15:30 초과) 점 = 애프터 시작
 * 해당 구간이 없으면 null(정규장만 있는 ETF 등).
 * @param {Array<string|null>} times - 'HH:MM' 배열(점 순서와 같음)
 * @returns {{openIdx: number|null, afterIdx: number|null}}
 */
export const sparkSessionMarks = (times) => {
  const list = Array.isArray(times) ? times : []
  const isRegular = (t) => t != null && t >= '09:00' && t <= '15:30'
  const hasPre = list.some((t) => t != null && t < '09:00')
  const openIdx = hasPre ? list.findIndex((t) => t != null && t >= '09:00') : -1
  const firstRegular = list.findIndex(isRegular)
  const afterIdx = firstRegular >= 0 ? list.findIndex((t, i) => i > firstRegular && t != null && t > '15:30') : -1
  return { openIdx: openIdx >= 0 ? openIdx : null, afterIdx: afterIdx >= 0 ? afterIdx : null }
}

/**
 * MACD/Signal 배열 → 히스토그램 막대 + 두 선 path(d). ETF 상세 'MACD (12, 26, 9)'
 * 카드(components/charts/MACDChart.jsx)와 같은 배색(히스토그램 양수 빨강/음수 파랑)을
 * 최종 픽셀 좌표로 직접 계산한다(스파크라인과 동일하게 <g transform>으로 배치).
 * @param {number[]} macdArr
 * @param {number[]} signalArr
 * @param {number} w - 사용 가능한 너비(px)
 * @param {number} h - 사용 가능한 높이(px)
 */
const buildMacdCombo = (macdArr, signalArr, w, h) => {
  if (!macdArr || macdArr.length < 2 || w <= 0 || h <= 0) return null
  const n = macdArr.length
  const histArr = macdArr.map((m, i) => m - signalArr[i])
  const all = [...macdArr, ...signalArr, 0]
  const min = Math.min(...all)
  const max = Math.max(...all)
  const range = max - min || 1
  const toY = (v) => h - ((v - min) / range) * h
  const stepX = w / (n - 1)
  const zeroY = toY(0)
  const barW = Math.min(6, stepX * 0.5)

  const toPath = (arr) => arr
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * stepX).toFixed(1)},${toY(v).toFixed(1)}`)
    .join(' ')

  const bars = histArr.map((v, i) => ({
    x: i * stepX - barW / 2,
    y: toY(Math.max(v, 0)),
    w: barW,
    h: Math.abs(toY(v) - zeroY),
    color: v >= 0 ? '#ef4444' : '#3b82f6', // MACDChart.jsx COLORS.MACD_HIST_POS/NEG과 동일
  }))

  return { macdLinePath: toPath(macdArr), signalLinePath: toPath(signalArr), bars }
}

/**
 * 히트맵 셀 SVG 렌더러 (셀마다 독립된 <svg> 안에서 x=0, y=0 기준으로 그린다)
 * 종목명, 일간·주간 변동률을 표시. 셀이 충분히 크면 이름 아래 일간·주간 등락률을
 * 한 줄로, 그 다음 줄에 분봉 스파크라인(+폭이 넉넉하면 MACD 미니차트)을 보여주고,
 * 작으면 기존 중앙정렬 텍스트를 보여준다.
 */
const HeatmapCell = (props) => {
  const { x, y, width, height, name, changePct, closePrice, sessionLabel, prevClose, weeklyReturn, sparkPrices, sparkMarks, macdSeries, isFallbackDay, isInvested } = props
  // 셀마다 별도 <svg>라 좌표(x, y)가 모두 0이다 — clipPath ID는 좌표 대신 useId로 고유하게 만든다
  // (드래그 오버레이가 같은 종목 셀을 한 번 더 그려도 충돌하지 않음).
  const clipId = `hm-clip-${useId().replace(/:/g, '')}`

  if (width < 2 || height < 2) return null

  const bgColor = getChangeColor(changePct)
  const textColor = getTextColor(changePct)

  // 텍스트 영역 내부 패딩 (상하 4px)
  const padY = 4
  const innerH = Math.max(height - 2, 0)
  const textAreaH = innerH - padY * 2

  // 셀 크기별 표시 레벨 (텍스트 영역 기준)
  const canShowName = width > 50 && textAreaH > 14
  const canShowPrice = width > 60 && textAreaH > 36
  const canShowChange = width > 40 && textAreaH > 14
  const canShowWeekly = width > 60 && textAreaH > 50

  // 오른쪽 위 상태 표시: NXT 개장 전·애프터 체결이면 그 구간, 아니면 직전 거래일 폴백일 때 '무거래'.
  // 개장 전엔 분봉이 어제 것(폴백)이라 '무거래'가 뜨지만, 실제로는 NXT 체결이 있으므로 구간을 우선한다.
  const cornerLabel = sessionLabel || (isFallbackDay ? '무거래' : null)

  // 셀 폭에 맞게 이름 자르기(구간 라벨은 '무거래'보다 길어 그만큼 이름 자리를 더 비운다)
  const maxChars = Math.floor((sessionLabel ? width - 50 : width) / 9)
  const displayName = name && name.length > maxChars
    ? name.slice(0, maxChars - 1) + '..'
    : name

  const changeStr = formatChangeWithArrow(changePct)

  const weeklyStr = weeklyReturn != null
    ? `주간 ${weeklyReturn >= 0 ? '+' : ''}${weeklyReturn.toFixed(1)}%`
    : ''

  // 표시할 줄 수에 따라 세로 간격 조정
  const lines = [canShowName, canShowPrice, canShowChange, canShowWeekly].filter(Boolean).length
  const lineHeight = 14
  // 텍스트 블록 중앙 정렬, 패딩 범위 내로 클램핑
  const centerY = y + 1 + padY + textAreaH / 2
  const blockH = (lines - 1) * lineHeight
  const rawStartY = centerY - blockH / 2
  const minStartY = y + 1 + padY + lineHeight / 2
  const maxStartY = y + height - 1 - padY - lineHeight / 2 - blockH
  const startY = Math.max(minStartY, Math.min(rawStartY, maxStartY))
  let currentLine = 0

  // 세로 스택형 레이아웃: 이름 → (일간%+주간% 한 줄) → (분봉 스파크라인 + MACD) 순.
  // 셀이 작으면 canShowSpark가 false가 되어 아래 기존 중앙정렬 텍스트로 자동 폴백한다.
  const padX = 8
  const nameRowH = 16
  const gapAfterName = 4
  const percentRowH = 16
  const gapAfterPercent = 4
  const detailTop = y + 1 + padY + nameRowH + gapAfterName   // 등락률 줄 시작
  const detailH = Math.max(textAreaH - nameRowH - gapAfterName, 0)
  const chartTop = detailTop + percentRowH + gapAfterPercent
  const chartRowH = Math.max(detailH - percentRowH - gapAfterPercent, 0)
  const contentX = x + 1 + padX
  const contentW = Math.max(width - 2 * padX, 0)

  // 예전엔 텍스트와 차트가 한 줄을 나눠 썼지만 이제 세로로 쌓이므로 폭은 덜 필요하고
  // (차트가 줄 전체를 씀) 높이는 더 필요하다(줄이 하나 늘었다).
  const canShowSpark = width >= 100 && innerH >= 80 && sparkPrices?.length >= 2
  const hasMacdData = macdSeries && macdSeries.length >= 2
  const canShowMacd = canShowSpark && width >= 170 && hasMacdData

  const chartGap = 8
  const chartH = Math.min(chartRowH, 48)
  const chartY = chartTop + (chartRowH - chartH) / 2
  const sparkW = canShowMacd ? Math.max(40, (contentW - chartGap) / 2) : Math.min(140, contentW)
  const macdW = sparkW
  const macdX = contentX + sparkW + chartGap
  const spark = buildSparkPath(sparkPrices, sparkW, chartH, prevClose)
  const macd = canShowMacd
    ? buildMacdCombo(macdSeries.map((p) => p.macd), macdSeries.map((p) => p.signal), macdW, chartH)
    : null

  // 네이티브 툴팁 텍스트
  const tooltipText = [
    name,
    closePrice ? `${sessionLabel ? '현재가' : '종가'}: ${formatPrice(closePrice)}원${sessionLabel ? ` ${sessionLabel}` : ''}` : '',
    `일간: ${changeStr}`,
    weeklyReturn != null ? `주간: ${weeklyStr}` : '',
    prevClose ? `전일 종가: ${formatPrice(Math.round(prevClose))}원 (미니그래프 점선)` : '',
    isFallbackDay ? '당일 거래 없음(최근 거래일 데이터)' : '',
  ].filter(Boolean).join('\n')

  return (
    <g>
      <defs>
        <clipPath id={clipId}>
          <rect x={x + 1} y={y + 1} width={Math.max(width - 2, 0)} height={innerH} rx={4} />
        </clipPath>
      </defs>
      <rect
        x={x + 1}
        y={y + 1}
        width={Math.max(width - 2, 0)}
        height={innerH}
        fill={bgColor}
        rx={4}
        stroke={isInvested ? '#00e5ff' : 'none'}
        strokeWidth={isInvested ? 3 : 0}
      />
      <title>{tooltipText}</title>
      <g clipPath={`url(#${clipId})`} style={{ pointerEvents: 'none' }}>
        {canShowSpark ? (
          <>
            <text
              x={contentX}
              y={y + 1 + padY + nameRowH / 2}
              textAnchor="start"
              dominantBaseline="central"
              fill={textColor}
              fontSize={12}
              fontWeight="600"
            >
              {displayName}
            </text>
            {cornerLabel && (
              <text
                data-testid="heatmap-corner-label"
                x={x + width - 1 - padX}
                y={y + 1 + padY + nameRowH / 2}
                textAnchor="end"
                dominantBaseline="central"
                fill={textColor}
                fontSize={9}
                fontWeight="700"
                opacity={0.85}
              >
                {cornerLabel}
              </text>
            )}
            <text
              x={contentX}
              y={detailTop + percentRowH / 2}
              textAnchor="start"
              dominantBaseline="central"
              fill={textColor}
              fontSize={14}
              fontWeight="bold"
            >
              {changeStr}
              {/* 주간 수익률은 같은 줄에 이어 붙인다(tspan). 고정 x 오프셋을 쓰면 등락률 글자
                  길이(▲/▼ 기호 포함)에 따라 두 값이 붙거나 겹친다. */}
              {weeklyReturn != null && (
                <tspan dx={6} fontSize={10} fontWeight="normal" opacity={0.8}>
                  {weeklyStr.replace('주간 ', '')}
                </tspan>
              )}
            </text>
            <g transform={`translate(${contentX}, ${chartY})`}>
              {/* 전일 종가 기준선 — 가격선이 이 위면 상승, 아래면 하락. 그래프가 보여주는 분봉 세션 기준이라
                  평소엔 셀 등락률과 같고, 직전 거래일 분봉으로 폴백한 날엔 그 세션의 전일 종가다. */}
              {spark.baseY != null && (
                <line
                  data-testid="heatmap-prev-close-line"
                  x1={0}
                  x2={sparkW}
                  y1={spark.baseY}
                  y2={spark.baseY}
                  stroke={textColor}
                  strokeWidth={1}
                  strokeDasharray="3,2"
                  opacity={0.7}
                />
              )}
              {/* 구간 경계 세로선(개장 시작·애프터 시작) — 셀이 작아 라벨 없이 얇은 점선만 긋는다. */}
              {[sparkMarks?.openIdx, sparkMarks?.afterIdx]
                .filter((idx) => idx != null && sparkPrices.length > 1)
                .map((idx) => {
                  const lx = (idx / (sparkPrices.length - 1)) * sparkW
                  return (
                    <line
                      key={idx}
                      data-testid="heatmap-session-line"
                      x1={lx}
                      x2={lx}
                      y1={0}
                      y2={chartH}
                      stroke={textColor}
                      strokeWidth={1}
                      strokeDasharray="2,2"
                      opacity={0.6}
                    />
                  )
                })}
              <path d={spark.areaPath} fill={textColor} opacity={0.18} />
              <path
                d={spark.linePath}
                fill="none"
                stroke={textColor}
                strokeWidth={1.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity={0.95}
              />
              <circle cx={spark.dotX} cy={spark.dotY} r={2} fill={textColor} />
            </g>
            {canShowMacd && macd && (
              <g transform={`translate(${macdX}, ${chartY})`}>
                {macd.bars.map((bar, i) => (
                  <rect key={i} x={bar.x} y={bar.y} width={bar.w} height={bar.h} fill={bar.color} opacity={0.8} />
                ))}
                <path
                  d={macd.macdLinePath}
                  fill="none"
                  stroke="#2563eb"
                  strokeWidth={1.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d={macd.signalLinePath}
                  fill="none"
                  stroke={textColor}
                  strokeWidth={1.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </g>
            )}
          </>
        ) : (
          <>
            {canShowName && (
              <text
                x={x + width / 2}
                y={startY + lineHeight * currentLine++}
                textAnchor="middle"
                dominantBaseline="central"
                fill={textColor}
                fontSize={11}
                fontWeight="600"
              >
                {displayName}
              </text>
            )}
            {canShowPrice && closePrice && (
              <text
                x={x + width / 2}
                y={startY + lineHeight * currentLine++}
                textAnchor="middle"
                dominantBaseline="central"
                fill={textColor}
                fontSize={10}
                fontWeight="normal"
              >
                {formatPrice(closePrice)}원
                {/* NXT 개장 전·애프터 체결가면 구간 표시(셀이 좁아 짧게) */}
                {sessionLabel && <tspan fontSize={9}> {sessionLabel}</tspan>}
              </text>
            )}
            {canShowChange && (
              <text
                x={x + width / 2}
                y={startY + lineHeight * currentLine++}
                textAnchor="middle"
                dominantBaseline="central"
                fill={textColor}
                fontSize={12}
                fontWeight="bold"
              >
                {changeStr}
              </text>
            )}
            {canShowWeekly && weeklyReturn != null && (
              <text
                x={x + width / 2}
                y={startY + lineHeight * currentLine++}
                textAnchor="middle"
                dominantBaseline="central"
                fill={textColor}
                fontSize={9}
                fontWeight="normal"
                opacity={0.85}
              >
                {weeklyStr}
              </text>
            )}
          </>
        )}
      </g>
    </g>
  )
}

// 격자 레이아웃: 셀 최소 너비·고정 높이·간격(px).
// 예전 Treemap(높이 220px, 12종목이면 6×2)과 같은 모양이 나오도록 맞춘 값이다.
const MIN_CELL_WIDTH = 170
const CELL_HEIGHT = 110
const CELL_GAP = 2
// 드래그가 끝난 직후 같은 포인터 동작으로 발생하는 click을 무시할 시간(ms).
// 무시하지 않으면 셀을 옮기고 손을 떼는 순간 상세페이지로 이동해 버린다.
const CLICK_SUPPRESS_AFTER_DRAG_MS = 250

/**
 * 종목 수와 컨테이너 너비로 열 수를 정한다. 한 줄에 들어갈 수 있는 최대 열 수로
 * 필요한 행 수를 구한 뒤, 그 행 수에 맞춰 열 수를 다시 줄여 행마다 셀 수가 고르게
 * 나뉘게 한다(12종목·최대 8열 → 2행 → 6열, 마지막 행만 듬성듬성해지지 않음).
 */
const computeColumns = (count, width) => {
  if (count === 0) return 1
  const maxCols = Math.max(1, Math.floor((width + CELL_GAP) / (MIN_CELL_WIDTH + CELL_GAP)))
  const rows = Math.ceil(count / maxCols)
  return Math.ceil(count / rows)
}

/**
 * 드래그 가능한 히트맵 셀 래퍼 (ETFCardGrid의 SortableCard와 같은 패턴)
 */
const SortableHeatmapCell = memo(function SortableHeatmapCell({ item, width, height, onCellClick, onContextMenu }) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: item.ticker })

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    cursor: isDragging ? 'grabbing' : 'pointer',
    width,
    height,
  }

  return (
    <div
      ref={setNodeRef}
      style={style}
      onClick={() => onCellClick(item.ticker)}
      onContextMenu={(e) => {
        e.preventDefault()
        onContextMenu?.(e.clientX, e.clientY, item.ticker, item.name)
      }}
      data-testid={`heatmap-cell-${item.ticker}`}
      {...attributes}
      {...listeners}
    >
      <svg width={width} height={height} style={{ display: 'block' }}>
        <HeatmapCell {...item} x={0} y={0} width={width} height={height} />
      </svg>
    </div>
  )
})

SortableHeatmapCell.propTypes = {
  item: PropTypes.object.isRequired,
  width: PropTypes.number.isRequired,
  height: PropTypes.number.isRequired,
  onCellClick: PropTypes.func.isRequired,
  onContextMenu: PropTypes.func,
}

/**
 * 히트맵 격자 + 드래그 정렬. 컨테이너 너비를 재야 하는데 useContainerWidth는 마운트 시점의
 * ref만 관측하므로, 데이터가 있을 때만 렌더되는 이 내부 컴포넌트에서 호출한다.
 */
function HeatmapGrid({ items, onOrderChange, onContextMenu }) {
  const navigate = useNavigate()
  const { containerRef, width } = useContainerWidth()
  const [activeId, setActiveId] = useState(null)
  const lastDragEndRef = useRef(0)

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8, // 8px 이동 후 드래그 시작 (클릭과 구분)
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  )

  const cols = computeColumns(items.length, width)
  const cellWidth = width > 0 ? (width - CELL_GAP * (cols - 1)) / cols : 0

  const sortableItems = useMemo(() => items.map((item) => item.ticker), [items])
  const activeItem = useMemo(() => items.find((item) => item.ticker === activeId), [items, activeId])

  const handleCellClick = useCallback((ticker) => {
    if (Date.now() - lastDragEndRef.current < CLICK_SUPPRESS_AFTER_DRAG_MS) return
    navigate(`/etf/${ticker}`)
  }, [navigate])

  const handleDragStart = (event) => {
    setActiveId(event.active.id)
  }

  const handleDragEnd = (event) => {
    const { active, over } = event
    lastDragEndRef.current = Date.now()
    if (over && active.id !== over.id) {
      const oldIndex = items.findIndex((item) => item.ticker === active.id)
      const newIndex = items.findIndex((item) => item.ticker === over.id)
      onOrderChange?.(arrayMove(items, oldIndex, newIndex).map((item) => item.ticker))
    }
    setActiveId(null)
  }

  const handleDragCancel = () => {
    lastDragEndRef.current = Date.now()
    setActiveId(null)
  }

  return (
    <div ref={containerRef} style={{ width: '100%' }}>
      {cellWidth > 0 && (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <SortableContext items={sortableItems} strategy={rectSortingStrategy}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: `repeat(${cols}, ${cellWidth}px)`,
                gap: CELL_GAP,
              }}
            >
              {items.map((item) => (
                <SortableHeatmapCell
                  key={item.ticker}
                  item={item}
                  width={cellWidth}
                  height={CELL_HEIGHT}
                  onCellClick={handleCellClick}
                  onContextMenu={onContextMenu}
                />
              ))}
            </div>
          </SortableContext>

          <DragOverlay>
            {activeItem ? (
              <div style={{ cursor: 'grabbing', opacity: 0.9 }}>
                <svg width={cellWidth} height={CELL_HEIGHT} style={{ display: 'block' }}>
                  <HeatmapCell {...activeItem} x={0} y={0} width={cellWidth} height={CELL_HEIGHT} />
                </svg>
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      )}
    </div>
  )
}

HeatmapGrid.propTypes = {
  items: PropTypes.array.isRequired,
  onOrderChange: PropTypes.func,
  onContextMenu: PropTypes.func,
}

/**
 * PortfolioHeatmap Component
 *
 * 대시보드 상단에 표시되는 포트폴리오 히트맵 (균등 격자)
 * - 셀 크기: 모든 종목 동일 (투자 종목 구분은 테두리 색상으로 표시)
 * - 셀 색상: 일간 변동률 (녹색=상승, 적색=하락)
 * - 셀 내용: 종목명, 종가, 일간 변동률, 주간 수익률
 * - 셀 클릭: ETF 상세 페이지로 이동
 * - 셀 드래그: 종목 순서 변경 (아래 종목 카드 그리드와 같은 순서를 공유)
 *
 * @param {Array} etfs - ETF 종목 배열
 * @param {Object} batchSummary - 배치 요약 데이터 {ticker: summary} (weekly_macd 포함)
 * @param {Function} onOrderChange - 드래그로 순서가 바뀌었을 때 콜백 (새 ticker 순서 배열)
 * @param {Function} onContextMenu - 셀 우클릭 콜백 (x, y, ticker, name)
 */
export default function PortfolioHeatmap({ etfs, batchSummary, quotes, intradayByTicker, onOrderChange, onContextMenu }) {
  const heatmapData = useMemo(() => {
    if (!etfs || etfs.length === 0 || !batchSummary) return []

    const items = []
    const todayStr = todayKst()

    for (const etf of etfs) {
      const summary = batchSummary[etf.ticker]
      const latestPrice = summary?.latest_price || summary?.prices?.[0]
      const liveQuote = quotes?.[etf.ticker]
      // 유동성이 낮아 당일 체결이 없는 종목은 백엔드가 직전 거래일 분봉으로
      // 폴백해서 돌려준다 — 스파크라인이 오늘 것처럼 보이지 않게 표시해둔다.
      const intraday = intradayByTicker?.[etf.ticker]
      const isFallbackDay = !!(intraday?.date && intraday.date !== todayStr)
      // 오늘(KST) 체결된 시세만 실시간으로 쓴다 — 날짜가 바뀐 뒤 남은 지난 시세는 섞지 않는다.
      // 장 시작 직후엔 오늘 분봉이 아직 없어 폴백 상태여도 값은 실시간으로 보여준다.
      const hasLiveQuote = isLiveToday(liveQuote)

      // 토스 실시간 시세가 있으면 그 값으로 종가·등락률을 교체(1초 주기 갱신).
      const closePrice = hasLiveQuote ? liveQuote.last : (latestPrice?.close_price ?? null)
      const changePct = hasLiveQuote && liveQuote.prev_close
        ? ((liveQuote.last - liveQuote.prev_close) / liveQuote.prev_close) * 100
        : (latestPrice?.daily_change_pct ?? 0)
      // 주간 수익률도 현재가와 함께 움직이도록 실시간 가격 기준으로 환산한다(카드와 동일).
      const weeklyReturn = liveWeeklyReturn(summary?.weekly_return ?? null, latestPrice, liveQuote)

      // 스파크라인: 과거 분봉(배치, 자동갱신 주기)은 그대로 두고 끝을 토스 실시간
      // 시세(quotes, 1초 주기)로 이어 붙인다(분이 바뀌었으면 교체가 아니라 덧붙임).
      // 직전 거래일 분봉에 오늘 현재가를 이어 붙이면 다른 날 그래프가 섞이므로 폴백일 땐 붙이지 않는다.
      const sparkPrices = hasLiveQuote && !isFallbackDay
        ? mergeLiveSparkline(intraday?.data, liveQuote)
        : (intraday?.data ?? []).map((d) => d.price)
      // 점마다의 분 시각 — 실시간 점이 덧붙었으면(길이 +1) 그 점은 마지막 체결 시각의 분이다.
      const sparkTimes = (intraday?.data ?? []).map((d) => d.datetime?.slice(11, 16) ?? null)
      if (sparkPrices.length > sparkTimes.length) sparkTimes.push(liveQuote?.updated_at?.slice(11, 16) ?? null)
      const sparkMarks = sparkSessionMarks(sparkTimes)
      // 미니그래프 기준선(전일 종가): 오늘 분봉 + 실시간 시세면 셀 등락률과 같은 KRX
      // 기준가(prev_close)를, 아니면(실시간 없음·직전 거래일 폴백) 그 분봉 세션 기준으로
      // 일봉에서 구한다.
      const prevClose = !isFallbackDay && liveQuote?.prev_close
        ? liveQuote.prev_close
        : sessionPrevClose(summary?.prices, intraday?.date)

      items.push({
        name: etf.name,
        ticker: etf.ticker,
        size: 1, // 모든 종목 동일 크기
        changePct: Number(changePct) || 0,
        closePrice,
        sessionLabel: quoteSessionLabel(liveQuote),
        prevClose,
        weeklyReturn: weeklyReturn != null ? Number(weeklyReturn) : null,
        sparkPrices,
        sparkMarks,
        macdSeries: summary?.weekly_macd ?? null,
        isFallbackDay,
        isInvested: !!(etf.purchase_price && etf.quantity),
      })
    }

    return items
  }, [etfs, batchSummary, quotes, intradayByTicker])

  if (heatmapData.length === 0) return null

  return (
    <div className="card p-4 mb-6">
      <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-3 flex flex-wrap items-center gap-2">
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 5a1 1 0 011-1h14a1 1 0 011 1v2a1 1 0 01-1 1H5a1 1 0 01-1-1V5zM4 13a1 1 0 011-1h6a1 1 0 011 1v6a1 1 0 01-1 1H5a1 1 0 01-1-1v-6zM16 13a1 1 0 011-1h2a1 1 0 011 1v6a1 1 0 01-1 1h-2a1 1 0 01-1-1v-6z" />
        </svg>
        전체 현황
        <span className="text-xs font-normal text-gray-500 dark:text-gray-400">
          ({heatmapData.length}종목)
        </span>
        <HeatmapLegend items={heatmapData} />
      </h3>
      <HeatmapGrid items={heatmapData} onOrderChange={onOrderChange} onContextMenu={onContextMenu} />
    </div>
  )
}

PortfolioHeatmap.propTypes = {
  etfs: PropTypes.array.isRequired,
  batchSummary: PropTypes.object,
  quotes: PropTypes.object,  // {ticker: {last, prev_close, ...}} (토스 실시간 시세)
  intradayByTicker: PropTypes.object,  // {ticker: {date, data: [{datetime, price}], ...}} (분봉 배치, date로 당일 거래 유무 판단)
  onOrderChange: PropTypes.func,
  onContextMenu: PropTypes.func,
}

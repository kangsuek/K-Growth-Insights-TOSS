import { useMemo, memo, useEffect, useRef } from 'react'
import PropTypes from 'prop-types'
import {
  ComposedChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Cell,
  ReferenceLine,
  ReferenceArea,
} from 'recharts'
import { formatPrice, formatVolume, getPriceChangeColorHex } from '../../utils/format'

// 기준선 값(전일 종가·지지/저항선·매입가)은 역산·평균이라 소수가 생긴다(예: 1,183,004.42).
// 원 단위 가격으로 읽히도록 반올림해 표시한다.
const formatWon = (value) => (value == null ? '-' : formatPrice(Math.round(value)))
import { useContainerWidth } from '../../hooks/useContainerWidth'
import { COLORS } from '../../constants'

// 정규장 구간(HH:MM). 09:00보다 이른 봉은 NXT 개장 전, 15:30(종가 단일가)보다 늦은 봉은 애프터 체결이다
// (KRX 장후 시간외 종가매매(15:40~16:00) 봉도 섞이지만 라벨은 개장 전과 맞춰 '애프터(NXT)'로 표시한다).
const MARKET_OPEN_TIME = '09:00'
const REGULAR_CLOSE_TIME = '15:30'
const NXT_FILL = '#8b5cf6'
const NXT_LABEL = '#7c3aed'
const SESSION_LINE = '#f59e0b'

/**
 * CustomTooltip 컴포넌트 - 분봉 차트 전용 툴팁
 */
const CustomTooltip = ({ active, payload }) => {
  if (!active || !payload || payload.length === 0) {
    return null
  }

  const data = payload[0].payload

  // datetime에서 시간만 추출
  const time = data.datetime ? data.datetime.split('T')[1]?.substring(0, 5) : '-'

  return (
    <div className="bg-white dark:bg-gray-800 p-3 border border-gray-300 dark:border-gray-700 rounded-lg shadow-lg transition-colors">
      <p className="text-sm font-semibold mb-2 text-gray-900 dark:text-gray-100">
        {time}
      </p>
      <div className="space-y-1 text-xs">
        {/* 시·고·저·종가 (캔들) */}
        {data.open_price != null && (
          <div className="flex justify-between gap-4">
            <span className="text-gray-600 dark:text-gray-400">시가:</span>
            <span className="text-gray-900 dark:text-gray-100">{formatPrice(data.open_price)}</span>
          </div>
        )}
        {data.high_price != null && (
          <div className="flex justify-between gap-4">
            <span className="text-gray-600 dark:text-gray-400">고가:</span>
            <span className="text-red-600 dark:text-red-400">{formatPrice(data.high_price)}</span>
          </div>
        )}
        {data.low_price != null && (
          <div className="flex justify-between gap-4">
            <span className="text-gray-600 dark:text-gray-400">저가:</span>
            <span className="text-blue-600 dark:text-blue-400">{formatPrice(data.low_price)}</span>
          </div>
        )}
        <div className="flex justify-between gap-4">
          <span className="text-gray-600 dark:text-gray-400">종가:</span>
          <span className="font-bold text-black dark:text-gray-100">{formatPrice(data.price)}</span>
        </div>
        {data.change_amount !== null && data.change_amount !== undefined && (
          <div className="flex justify-between gap-4">
            <span className="text-gray-600 dark:text-gray-400">전일비:</span>
            <span
              className="font-semibold"
              style={{ color: getPriceChangeColorHex(data.change_amount) }}
            >
              {data.change_amount > 0 ? '+' : ''}
              {formatPrice(data.change_amount)}
              {data.change_pct !== null && data.change_pct !== undefined && (
                <> ({data.change_pct > 0 ? '+' : ''}{data.change_pct.toFixed(2)}%)</>
              )}
            </span>
          </div>
        )}
        {data.volume && (
          <div className="flex justify-between gap-4">
            <span className="text-gray-600 dark:text-gray-400">거래량:</span>
            <span className="font-semibold text-gray-900 dark:text-gray-100">
              {formatVolume(data.volume)}
            </span>
          </div>
        )}
        {data.bid_volume && (
          <div className="flex justify-between gap-4">
            <span className="text-gray-600 dark:text-gray-400">매수잔량:</span>
            <span className="font-semibold text-red-600 dark:text-red-400">
              {formatVolume(data.bid_volume)}
            </span>
          </div>
        )}
        {data.ask_volume && (
          <div className="flex justify-between gap-4">
            <span className="text-gray-600 dark:text-gray-400">매도잔량:</span>
            <span className="font-semibold text-blue-600 dark:text-blue-400">
              {formatVolume(data.ask_volume)}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * IntradayChart 컴포넌트
 * 분봉(시간별 체결) 데이터를 시각화하는 차트
 *
 * @param {Array} data - 분봉 데이터 배열
 * @param {string} ticker - 종목 코드
 * @param {number} height - 차트 높이 (기본값: 300)
 * @param {number} previousClose - 전일 종가 (기준선 표시용)
 * @param {number} purchasePrice - 매입 평균가 (기준선 표시용)
 */
const IntradayChart = memo(function IntradayChart({
  data = [],
  ticker,
  height = 300,
  previousClose = null,
  purchasePrice = null,
  pivotLevels = null,
  fitToWidth = false,
}) {
  // 컨테이너 너비 측정
  const { containerRef, width: containerWidth } = useContainerWidth()

  // 데이터 전처리 및 메모이제이션
  const chartData = useMemo(() => {
    if (!data || data.length === 0) return []

    // 시간순 정렬 확인 (이미 정렬되어 있어야 함)
    const sortedData = [...data].sort((a, b) => {
      const timeA = new Date(a.datetime).getTime()
      const timeB = new Date(b.datetime).getTime()
      return timeA - timeB
    })

    // 거래량 막대 색: 직전 분봉 대비 등락(틱 방향)으로 판정한다.
    // 상승(빨강)/하락(파랑), 변동 없으면 직전 방향을 유지한다(HTS 관례).
    // 첫 봉은 직전이 없어 자기 시가 대비 종가로 시드한다.
    let prevPrice = null
    let prevRising = sortedData.length > 0 && sortedData[0].open_price != null
      ? sortedData[0].price >= sortedData[0].open_price
      : true

    return sortedData.map((item) => {
      let isRising = prevRising
      if (prevPrice != null && item.price != null) {
        if (item.price > prevPrice) isRising = true
        else if (item.price < prevPrice) isRising = false
        // 같으면 직전 방향 유지
      }
      prevPrice = item.price
      prevRising = isRising
      const volumeColor = isRising ? COLORS.VOLUME_UP : COLORS.VOLUME_DOWN

      // datetime에서 시간만 추출 (HH:MM 형식)
      const time = item.datetime.split('T')[1]?.substring(0, 5) || item.datetime

      return {
        ...item,
        time,
        volumeColor,
      }
    })
  }, [data])

  // 표시할 피봇 레벨 결정
  const visiblePivotLevels = useMemo(() => {
    if (!pivotLevels) return []
    const prices = chartData.map((d) => d.price).filter((p) => p != null)
    if (prices.length === 0) return []
    const dataMin = Math.min(...prices)
    const dataMax = Math.max(...prices)
    const range = dataMax - dataMin
    const expandedMin = dataMin - range * 0.3
    const expandedMax = dataMax + range * 0.3

    const levels = [
      { key: 'r1', label: 'R1', value: pivotLevels.r1, color: '#f87171', dash: '5 5', width: 1 },
      { key: 'r2', label: 'R2', value: pivotLevels.r2, color: '#ef4444', dash: '4 4', width: 1 },
      { key: 'r3', label: 'R3', value: pivotLevels.r3, color: '#dc2626', dash: '3 3', width: 0.8 },
      { key: 'pp', label: 'PP', value: pivotLevels.pp, color: '#8b5cf6', dash: '6 3', width: 1.5 },
      { key: 's1', label: 'S1', value: pivotLevels.s1, color: '#60a5fa', dash: '5 5', width: 1 },
      { key: 's2', label: 'S2', value: pivotLevels.s2, color: '#3b82f6', dash: '4 4', width: 1 },
      { key: 's3', label: 'S3', value: pivotLevels.s3, color: '#2563eb', dash: '3 3', width: 0.8 },
    ]

    // PP, R1, R2, S1, S2는 기본 표시. R3/S3는 범위 내일 때만
    return levels.filter(l => {
      if (l.value == null) return false
      if (l.key === 'r3' || l.key === 's3') {
        return l.value >= expandedMin && l.value <= expandedMax
      }
      return true
    })
  }, [pivotLevels, chartData])

  // X축 틱 간격 계산 (약 6-8개 틱)
  const tickInterval = Math.max(1, Math.floor(chartData.length / 7))

  // NXT 개장 전(~08:50)·애프터(15:40~20:00, NXT·KRX 시간외) 구간과 그 경계. X축이 time 카테고리라 실제 있는 봉의 time으로 표시한다.
  // pre/after: 각 구간 봉의 처음·끝(없으면 null), openTime: 개장 전 봉 뒤에 오는 첫 정규장(09:00~) 봉,
  // afterStart: 정규장 봉 뒤에 오는 첫 애프터(15:30 이후) 봉 — 두 시각에 세로선을 긋는다.
  const sessionMarks = useMemo(() => {
    const span = (rows) => (rows.length ? { first: rows[0].time, last: rows[rows.length - 1].time } : null)
    const pre = span(chartData.filter((d) => d.time < MARKET_OPEN_TIME))
    const after = span(chartData.filter((d) => d.time > REGULAR_CLOSE_TIME))
    if (!pre && !after) return null
    const hasRegular = chartData.some((d) => d.time >= MARKET_OPEN_TIME && d.time <= REGULAR_CLOSE_TIME)
    return {
      pre,
      after,
      openTime: pre && hasRegular ? chartData.find((d) => d.time >= MARKET_OPEN_TIME)?.time ?? null : null,
      afterStart: after && (pre || hasRegular) ? after.first : null,
    }
  }, [chartData])

  // X축 틱 배열 생성 (첫 번째와 마지막 시간 포함, 중복 제거)
  const xAxisTicks = useMemo(() => {
    if (!chartData || chartData.length === 0) return []
    
    const firstTime = chartData[0]?.time
    const lastTime = chartData[chartData.length - 1]?.time
    
    if (!firstTime || !lastTime) return []
    
    // 중복 방지를 위해 Set 사용
    const ticksSet = new Set()
    const ticks = []
    
    // 첫 번째 시간 추가
    if (firstTime) {
      ticksSet.add(firstTime)
      ticks.push(firstTime)
    }
    
    // 중간 틱 추가 (간격에 따라, 마지막 제외)
    for (let i = tickInterval; i < chartData.length - 1; i += tickInterval) {
      const time = chartData[i].time
      if (time && !ticksSet.has(time)) {
        ticksSet.add(time)
        ticks.push(time)
      }
    }
    
    // 마지막 시간 추가 (중복이 아닌 경우에만)
    if (lastTime && !ticksSet.has(lastTime)) {
      ticks.push(lastTime)
    }

    // 구간 경계 시각(개장 시작·애프터 시작)은 세로선과 맞물리도록 항상 눈금에 넣는다.
    // 경계·마지막 눈금에 너무 가까운 중간 눈금은 빼서 글자가 겹치지 않게 한다.
    const marks = [sessionMarks?.openTime, sessionMarks?.afterStart].filter((t) => t && !ticksSet.has(t))
    const indexOf = (t) => chartData.findIndex((d) => d.time === t)
    const anchorIdx = [...marks.map(indexOf), chartData.length - 1]
    const gap = Math.max(1, Math.floor(tickInterval / 2))
    const kept = ticks.filter((t, i) => {
      if (i === 0 || i === ticks.length - 1) return true
      const idx = indexOf(t)
      return anchorIdx.every((m) => Math.abs(idx - m) >= gap)
    })
    return [...kept, ...marks].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  }, [chartData, tickInterval, sessionMarks])

  // 가로 스크롤 보기에서는 최신 구간(애프터 쪽)이 먼저 보이게 오른쪽 끝에 붙인다. 사용자가 왼쪽으로 옮겨 보고
  // 있으면 자동 갱신 때 위치를 빼앗지 않고, 다시 끝까지 밀면 새 봉을 따라간다. 종목·날짜가 바뀌면 다시 끝으로.
  const pinnedRef = useRef(true)
  const hasData = chartData.length > 0
  const sessionKey = `${ticker}|${chartData[0]?.datetime?.slice(0, 10) ?? ''}`
  useEffect(() => {
    pinnedRef.current = true
  }, [sessionKey])
  useEffect(() => {
    const el = containerRef.current
    if (!el) return undefined
    const onScroll = () => {
      pinnedRef.current = el.scrollLeft + el.clientWidth >= el.scrollWidth - 30
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
    // 데이터가 없을 때는 스크롤 컨테이너가 그려지지 않으므로, 데이터가 생기면 다시 붙인다.
  }, [containerRef, hasData])
  useEffect(() => {
    const el = containerRef.current
    if (el && pinnedRef.current && !fitToWidth) el.scrollLeft = el.scrollWidth
  }, [containerRef, chartData.length, containerWidth, fitToWidth, sessionKey])

  // 데이터 없음 상태 처리
  if (!chartData || chartData.length === 0) {
    return (
      <div
        className="flex items-center justify-center bg-gray-50 dark:bg-gray-800 rounded-lg transition-colors"
        style={{ height: `${height}px` }}
        role="img"
        aria-label="분봉 차트 - 데이터 없음"
      >
        <div className="text-center">
          <svg className="w-12 h-12 mx-auto mb-2 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
          </svg>
          <p className="text-gray-500 dark:text-gray-400">분봉 데이터가 없습니다.</p>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">
            장중이 아니거나 휴장일입니다.
          </p>
        </div>
      </div>
    )
  }

  // Y축 도메인 계산 — 캔들 고·저가와 전일 종가 기준으로만 잡는다.
  // 피봇값(S2/R2 등)을 도메인에 포함하면 축이 그만큼 늘어나 캔들이 눌려 작게
  // 보이므로 제외한다. 피봇선은 아래에서 그리되, 이 도메인 밖(멀리 있는 지지/저항)은
  // 자연히 잘려 안 보인다(장중엔 가격 근처 지지/저항만 의미 있음).
  const highs = chartData.map((d) => d.high_price).filter((p) => p != null)
  const lows = chartData.map((d) => d.low_price).filter((p) => p != null)
  const allPriceValues = [
    ...highs,
    ...lows,
    ...(previousClose != null ? [previousClose] : []),
    // 매입가도 도메인에 넣어, 장중 가격대와 떨어져 있어도 기준선이 잘리지 않게 한다.
    ...(purchasePrice != null ? [purchasePrice] : []),
  ]
  const minPrice = Math.min(...allPriceValues)
  const maxPrice = Math.max(...allPriceValues)
  const priceMargin = (maxPrice - minPrice) * 0.05 || maxPrice * 0.01
  const priceDomain = [
    Math.floor(minPrice - priceMargin),
    Math.ceil(maxPrice + priceMargin),
  ]

  // Y축 도메인 계산 (거래량)
  // 개장 첫 봉 등 거래량 급증이 축 최대치를 지배하면 나머지 막대가 눌려 안 보인다.
  // 95백분위를 상한으로 써서 일반 막대가 충분한 높이를 갖게 하고, 이를 넘는 급증
  // 봉은 패널 상단에서 잘리게 둔다(HTS·일반 차트 관례).
  const volumes = chartData.map((d) => d.volume).filter((v) => v != null)
  const maxVolume = Math.max(...volumes) || 0
  const sortedVolumes = [...volumes].sort((a, b) => a - b)
  const p95Volume = sortedVolumes.length
    ? sortedVolumes[Math.min(sortedVolumes.length - 1, Math.floor(sortedVolumes.length * 0.95))]
    : 0
  const volumeDomain = [0, Math.ceil((p95Volume || maxVolume) * 1.1) || 1]

  // 기준 가격대 설명 목록(전일 종가 + 피봇). 차트 도메인 밖으로 잘려 선이 안 보여도
  // 값은 여기서 확인할 수 있게 표시한다. 색은 차트의 해당 선 색과 맞춘다.
  const priceGuide = [
    ...(previousClose != null
      ? [{ key: 'prev', label: '전일', name: '전일 종가', color: '#9ca3af', value: previousClose }]
      : []),
    ...(purchasePrice != null
      ? [{ key: 'buy', label: '매입', name: '매입 평균가', color: '#22c55e', value: purchasePrice }]
      : []),
    ...(pivotLevels
      ? [
          { key: 'r2', label: 'R2', name: '2차 저항선', color: '#ef4444', value: pivotLevels.r2 },
          { key: 'r1', label: 'R1', name: '1차 저항선', color: '#f87171', value: pivotLevels.r1 },
          { key: 'pp', label: 'PP', name: '중심선(피봇)', color: '#8b5cf6', value: pivotLevels.pp },
          { key: 's1', label: 'S1', name: '1차 지지선', color: '#60a5fa', value: pivotLevels.s1 },
          { key: 's2', label: 'S2', name: '2차 지지선', color: '#3b82f6', value: pivotLevels.s2 },
        ]
      : []),
  ].filter((p) => p.value != null)

  // 캔들스틱 렌더러(일별 가격 차트와 동일 방식). 분마다 시·고·저·종가로 캔들을
  // 그린다. 종가>=시가면 양봉(빨강), 아니면 음봉(파랑). dataKey='high_price'라
  // props.y=고가 픽셀, y+barH=priceDomain[0] 픽셀이므로 이를 기준으로 환산한다.
  const renderCandlestick = (props) => {
    const { x, y, width, height: barH, payload } = props
    if (!payload?.high_price || barH <= 0) return null
    const { open_price, high_price, low_price, price } = payload
    if (open_price == null || low_price == null || price == null) return null
    const isRising = price >= open_price
    const color = isRising ? COLORS.PRICE_UP : COLORS.PRICE_DOWN

    const range = high_price - priceDomain[0]
    if (range <= 0) return null
    const toPixel = (p) => y + barH - ((p - priceDomain[0]) / range) * barH

    const highPx = y
    const lowPx = toPixel(low_price)
    const openPx = toPixel(open_price)
    const closePx = toPixel(price)
    const bodyTop = Math.min(openPx, closePx)
    const bodyH = Math.max(1, Math.abs(closePx - openPx))
    const cx = x + width / 2
    const bodyW = Math.max(2, width * 0.7)

    return (
      <g>
        <line x1={cx} y1={highPx} x2={cx} y2={bodyTop} stroke={color} strokeWidth={1} />
        <rect x={cx - bodyW / 2} y={bodyTop} width={bodyW} height={bodyH} fill={color} stroke={color} strokeWidth={1} />
        <line x1={cx} y1={bodyTop + bodyH} x2={cx} y2={lowPx} stroke={color} strokeWidth={1} />
      </g>
    )
  }

  // 공유 툴팁 설정(가격·거래량 패널에 동일 적용).
  const tooltipProps = {
    content: <CustomTooltip />,
    cursor: { stroke: COLORS.CHART_CURSOR, strokeWidth: 1, strokeDasharray: '5 5' },
    isAnimationActive: false,
    wrapperStyle: { outline: 'none' },
    contentStyle: { backgroundColor: 'transparent', border: 'none', padding: 0, boxShadow: 'none' },
  }

  // 가격 / 거래량 패널 높이 분배(HTS처럼 하단에 거래량 별도 패널). 두 패널의 Y축
  // 폭(60)과 좌우 여백을 맞춰 플롯 영역을 세로로 정렬한다.
  const AXIS_WIDTH = 60
  const priceH = Math.round(height * 0.72)
  const volumeH = Math.round(height * 0.28)
  const pricePanelMargin = { top: 10, right: 15, left: 0, bottom: 0 }
  const volumePanelMargin = { top: 4, right: 15, left: 0, bottom: 20 }

  // 거래량 막대 폭을 10px로 고정한다. 봉 수 × (막대폭+간격)이 컨테이너보다 넓으면
  // 가로 스크롤한다(HTS처럼). Y축 폭만큼 여유를 더해 플롯 영역이 잘리지 않게 한다.
  // fitToWidth면 고정폭·스크롤 없이 컨테이너 폭에 전체 세션을 맞춘다(한 화면 보기).
  const BAR_WIDTH = 10
  const chartPixelWidth = AXIS_WIDTH + chartData.length * (BAR_WIDTH + 1) + 20
  const needScroll = !fitToWidth && chartPixelWidth > (containerWidth || 0)
  const innerStyle = fitToWidth
    ? { width: '100%' }
    : { width: `${chartPixelWidth}px`, minWidth: '100%' }

  return (
    <div
      ref={containerRef}
      className={`w-full ${needScroll ? 'overflow-x-auto' : ''}`}
      role="img"
      aria-label={`${ticker} 분봉 차트`}
    >
      <div style={innerStyle}>
      {/* ── 가격 패널 ── */}
      <ResponsiveContainer width="100%" height={priceH}>
        <ComposedChart data={chartData} margin={pricePanelMargin}>
          <CartesianGrid strokeDasharray="3 3" stroke={COLORS.CHART_GRID} />
          <XAxis dataKey="time" hide />
          <YAxis
            orientation="left"
            tickFormatter={formatPrice}
            tick={{ fontSize: 11 }}
            stroke={COLORS.CHART_AXIS}
            domain={priceDomain}
            width={AXIS_WIDTH}
          />
          <Tooltip {...tooltipProps} />

          {/* 개장 전(NXT)·애프터(NXT) 구간 음영 + 개장 시작·애프터 시작 세로선 */}
          {sessionMarks?.pre && (
            <ReferenceArea
              x1={sessionMarks.pre.first}
              x2={sessionMarks.pre.last}
              fill={NXT_FILL}
              fillOpacity={0.12}
              label={{ value: '개장 전(NXT)', position: 'insideTopLeft', fill: NXT_LABEL, fontSize: 10 }}
            />
          )}
          {sessionMarks?.after && (
            <ReferenceArea
              x1={sessionMarks.after.first}
              x2={sessionMarks.after.last}
              fill={NXT_FILL}
              fillOpacity={0.12}
              label={{ value: '애프터(NXT)', position: 'insideTopRight', fill: NXT_LABEL, fontSize: 10 }}
            />
          )}
          {sessionMarks?.openTime && (
            <ReferenceLine
              x={sessionMarks.openTime}
              stroke={SESSION_LINE}
              strokeWidth={1.5}
              strokeDasharray="4 3"
              // 라벨은 세로선 오른쪽(정규장 쪽)에 둔다 — 개장 전 구간이 좁을 때 '개장 전(NXT)' 라벨과 겹치지 않게.
              label={{ value: '개장 시작', position: 'insideTopLeft', fill: SESSION_LINE, fontSize: 10, fontWeight: 'bold' }}
            />
          )}
          {sessionMarks?.afterStart && (
            <ReferenceLine
              x={sessionMarks.afterStart}
              stroke={SESSION_LINE}
              strokeWidth={1.5}
              strokeDasharray="4 3"
              label={{ value: '애프터 시작', position: 'insideTopRight', fill: SESSION_LINE, fontSize: 10, fontWeight: 'bold' }}
            />
          )}

          {/* 분봉 캔들스틱 (분마다 시·고·저·종가, 양봉=빨강/음봉=파랑) */}
          <Bar dataKey="high_price" shape={renderCandlestick} isAnimationActive={false} legendType="none" />

          {/* 전일 종가 기준선 */}
          {previousClose && (
            <ReferenceLine
              y={previousClose}
              stroke="#9ca3af"
              strokeDasharray="5 5"
              strokeWidth={1}
              label={{
                value: `전일 ${formatWon(previousClose)}`,
                position: 'insideTopRight',
                fill: '#9ca3af',
                fontSize: 10,
              }}
            />
          )}

          {/* 매입가 기준선 (일별 가격 차트와 같은 초록 점선) */}
          {purchasePrice && (
            <ReferenceLine
              y={purchasePrice}
              stroke="#22c55e"
              strokeDasharray="5 5"
              strokeWidth={1.5}
              label={{
                value: `매입가 ${formatWon(purchasePrice)}`,
                position: 'insideBottomRight',
                fill: '#22c55e',
                fontSize: 10,
                fontWeight: 'bold',
              }}
            />
          )}

          {/* 피봇 레벨 수평선 — 캔들 도메인 안(가격 근처)에 있는 것만 표시.
              멀리 있는 지지/저항은 그리지 않아 캔들이 눌리지 않게 한다. */}
          {visiblePivotLevels
            .filter((level) => level.value >= priceDomain[0] && level.value <= priceDomain[1])
            .map((level) => (
              <ReferenceLine
                key={level.key}
                y={level.value}
                stroke={level.color}
                strokeDasharray={level.dash}
                strokeWidth={level.width}
                label={{
                  value: `${level.label} ${formatWon(level.value)}`,
                  position: 'insideTopLeft',
                  fill: level.color,
                  fontSize: 9,
                }}
              />
            ))}
        </ComposedChart>
      </ResponsiveContainer>

      {/* ── 거래량 패널 ── */}
      <ResponsiveContainer width="100%" height={volumeH}>
        <ComposedChart data={chartData} margin={volumePanelMargin}>
          <CartesianGrid strokeDasharray="3 3" stroke={COLORS.CHART_GRID} vertical={false} />
          <XAxis
            dataKey="time"
            tick={{ fontSize: 11 }}
            stroke={COLORS.CHART_AXIS}
            interval={0}
            ticks={xAxisTicks}
            angle={-45}
            textAnchor="end"
            height={40}
          />
          <YAxis
            orientation="left"
            tickFormatter={formatVolume}
            tick={{ fontSize: 10 }}
            stroke={COLORS.CHART_AXIS}
            domain={volumeDomain}
            // 기본값이면 축이 데이터 최대에 맞춰 확장돼 상한(p95)이 무시된다.
            // overflow를 허용해 상한을 강제하고, 급증 봉은 상단에서 잘리게 둔다.
            allowDataOverflow
            width={AXIS_WIDTH}
          />
          <Tooltip {...tooltipProps} />
          {[sessionMarks?.pre, sessionMarks?.after].filter(Boolean).map((range) => (
            <ReferenceArea key={`area-${range.first}`} x1={range.first} x2={range.last} fill={NXT_FILL} fillOpacity={0.12} />
          ))}
          {[sessionMarks?.openTime, sessionMarks?.afterStart].filter(Boolean).map((t) => (
            <ReferenceLine key={`line-${t}`} x={t} stroke={SESSION_LINE} strokeWidth={1.5} strokeDasharray="4 3" />
          ))}
          <Bar dataKey="volume" opacity={0.7} name="거래량" barSize={fitToWidth ? undefined : BAR_WIDTH} isAnimationActive={false}>
            {chartData.map((entry, index) => (
              <Cell key={`cell-${index}`} fill={entry.volumeColor} />
            ))}
          </Bar>
        </ComposedChart>
      </ResponsiveContainer>
      </div>

      {/* ── 범례 ── */}
      <div className="flex justify-center gap-5 pt-1 text-xs">
        <div className="flex items-center gap-1.5">
          <span className="inline-block w-2.5 h-3 rounded-sm" style={{ background: COLORS.PRICE_UP }}></span>
          <span className="text-gray-600 dark:text-gray-400">양봉(상승)</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="inline-block w-2.5 h-3 rounded-sm" style={{ background: COLORS.PRICE_DOWN }}></span>
          <span className="text-gray-600 dark:text-gray-400">음봉(하락)</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="inline-block w-3 h-3 rounded-sm bg-gray-400 opacity-70"></span>
          <span className="text-gray-600 dark:text-gray-400">거래량</span>
        </div>
      </div>

      {/* ── 기준 가격대(전일 종가 + 지지/저항) 설명 ── */}
      {priceGuide.length > 0 && (
        <div className="mt-3 pt-3 border-t border-gray-100 dark:border-gray-700/60">
          <p className="text-xs font-medium text-gray-600 dark:text-gray-300 mb-2">
            전일 종가 · 지지선 / 저항선 (전일 고·저·종가로 계산한 피봇)
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1.5">
            {priceGuide.map((p) => (
              <div key={p.key} className="flex items-center gap-2 text-xs">
                <span
                  className="inline-flex items-center justify-center w-8 py-0.5 rounded text-[10px] font-bold text-white flex-shrink-0"
                  style={{ background: p.color }}
                >
                  {p.label}
                </span>
                <span className="text-gray-600 dark:text-gray-400">{p.name}</span>
                <span className="ml-auto font-medium text-gray-800 dark:text-gray-200 tabular-nums">
                  {formatWon(p.value)}원
                </span>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-gray-400 dark:text-gray-500 leading-relaxed">
            <span className="text-red-500 font-medium">저항선(R)</span>은 상승 시 매도 압력이 커지는 가격대,{' '}
            <span className="text-blue-500 font-medium">지지선(S)</span>은 하락 시 매수세가 유입되는 가격대입니다.{' '}
            <span className="text-purple-500 font-medium">중심선(PP)</span> 위는 강세, 아래는 약세로 봅니다.
          </p>
        </div>
      )}
    </div>
  )
})

IntradayChart.propTypes = {
  data: PropTypes.arrayOf(
    PropTypes.shape({
      datetime: PropTypes.string.isRequired,
      price: PropTypes.number.isRequired,
      open_price: PropTypes.number,
      high_price: PropTypes.number,
      low_price: PropTypes.number,
      change_amount: PropTypes.number,
      change_pct: PropTypes.number,
      volume: PropTypes.number,
      bid_volume: PropTypes.number,
      ask_volume: PropTypes.number,
    })
  ),
  ticker: PropTypes.string.isRequired,
  height: PropTypes.number,
  fitToWidth: PropTypes.bool,
  previousClose: PropTypes.number,
  purchasePrice: PropTypes.number,
  pivotLevels: PropTypes.shape({
    pp: PropTypes.number,
    r1: PropTypes.number,
    r2: PropTypes.number,
    r3: PropTypes.number,
    s1: PropTypes.number,
    s2: PropTypes.number,
    s3: PropTypes.number,
  }),
}

export default IntradayChart

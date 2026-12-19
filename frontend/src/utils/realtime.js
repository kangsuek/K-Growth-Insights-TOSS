/**
 * 토스 실시간 시세(useRealtimeMarket의 quotes)를 배치(DB) 시세와 합치는 공용 헬퍼.
 *
 * 화면은 1초마다 갱신되는 실시간 현재가와, 스케줄러가 최대 10분 주기로 수집한 일봉을 함께 쓴다.
 * 둘을 그대로 나란히 두면 현재가는 움직이는데 차트의 오늘 봉·주간 수익률은 멈춰 있어
 * 서로 다른 값을 보여준다 — 오늘 봉과 현재가 기반 지표를 실시간 값으로 맞추는 계산을 여기 모은다.
 */

const kstParts = () => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date())
  const get = (type) => parts.find((p) => p.type === type)?.value
  // 일부 런타임은 자정을 '24'로 표기한다 — intraday_prices.datetime 형식에 맞춰 '00'으로 보정.
  const hour = get('hour') === '24' ? '00' : get('hour')
  return { year: get('year'), month: get('month'), day: get('day'), hour, minute: get('minute') }
}

/**
 * 오늘 날짜(KST, YYYY-MM-DD). 클라이언트 로컬 타임존과 무관하게 Asia/Seoul 기준이다.
 */
export function todayKst() {
  const { year, month, day } = kstParts()
  return `${year}-${month}-${day}`
}

/**
 * 현재 KST 기준 "이번 분"을 intraday_prices.datetime과 동일한 포맷으로 반환한다
 * (타임존 오프셋 없는 YYYY-MM-DDTHH:MM:00, 초 단위 절삭).
 */
export function nowKstMinuteIso() {
  const { year, month, day, hour, minute } = kstParts()
  return `${year}-${month}-${day}T${hour}:${minute}:00`
}

/**
 * 오늘(KST) 체결로 갱신된 실시간 시세인지. 장 시작 전에는 quotes에 전일 체결값이 남아 있을 수
 * 있는데, 이를 오늘 봉으로 섞으면 안 되므로 updated_at 날짜로 거른다.
 */
export function isLiveToday(quote) {
  return quote?.last != null && typeof quote.updated_at === 'string'
    && quote.updated_at.slice(0, 10) === todayKst()
}

/**
 * 마지막 체결이 정규장 밖(NXT 개장 전·애프터)이면 현재가 옆에 붙일 라벨, 아니면 null.
 *
 * 토스 체결은 KRX 정규장과 NXT 프리·애프터를 합산해 오므로, 장 밖 가격이 현재가로 보일 때
 * 어느 시간대 체결인지 알려 준다(백엔드 quote.session, 체결 시각 기준).
 */
export function quoteSessionLabel(quote) {
  if (!isLiveToday(quote)) return null
  if (quote.session === 'pre') return '개장 전(NXT)'
  if (quote.session === 'after') return '애프터(NXT)'
  return null
}

/**
 * 오늘 정규장 체결가(오늘 봉 종가·주간 수익률용). 정규장 체결 전이거나 오늘 시세가 아니면 null.
 */
export function regularLast(quote) {
  return isLiveToday(quote) && quote.regular_last != null ? quote.regular_last : null
}

/**
 * 최신순(DESC) 일봉 배열의 오늘 봉을 실시간 시세로 합친 새 배열을 반환한다.
 *
 * - 오늘 봉은 **정규장 체결로만** 만든다: 종가는 정규장 마지막 체결가(regular_last), 시가/고가/저가는
 *   quote 값(백엔드가 정규장 체결로만 계산). NXT 개장 전·애프터 가격은 섞지 않는다.
 * - 맨 앞 행이 오늘이면 그 행을 교체한다: 시가/고가/저가는 실시간(정규장) 값 우선 — DB 행(네이버
 *   통합 시세, NXT 포함)은 실시간 값이 없을 때만 쓴다. 종가는 정규장 마지막 체결가, 등락률은 기준가로 재계산.
 *   거래량은 WS 체결이 누적 거래량을 주지 않아 기존(배치) 값을 유지한다.
 * - 맨 앞 행이 오늘이 아니면 allowAppend일 때만 오늘 봉을 새로 붙인다(거래량 null).
 *   과거 기간을 조회 중인 차트에 오늘 봉이 끼어들지 않도록 호출부가 결정한다.
 * - 오늘 정규장 체결이 없으면(장 시작 전 등) 원본을 그대로 돌려준다.
 *
 * @param {Array} pricesDesc - [{date, open_price, high_price, low_price, close_price, volume, daily_change_pct}] 최신순
 * @param {Object} quote - {open, high, low, last, regular_last, prev_close, updated_at}
 * @param {{allowAppend?: boolean}} options
 * @returns {Array}
 */
export function mergeLiveDailyCandle(pricesDesc, quote, { allowAppend = false } = {}) {
  const last = regularLast(quote)
  if (!Array.isArray(pricesDesc) || last == null) return pricesDesc

  const today = todayKst()
  const changePct = quote.prev_close ? ((last - quote.prev_close) / quote.prev_close) * 100 : null
  const head = pricesDesc[0]

  if (head?.date === today) {
    // 시가/고가/저가는 실시간(정규장 전용, 백엔드가 1분봉으로 보정)을 그대로 쓴다. DB 오늘 행(네이버)은
    // NXT 프리마켓까지 합친 통합 시세라 고가/저가를 섞으면 장 밖 가격이 오늘 봉에 들어간다
    // (2026-12-16 009150: 네이버 시가·고가 886,000·893,000 = NXT 프리마켓 값). 실시간 값이 없을 때만 폴백.
    const highs = (quote.high != null ? [quote.high, last] : [head.high_price, last]).filter((v) => v != null)
    const lows = (quote.low != null ? [quote.low, last] : [head.low_price, last]).filter((v) => v != null)
    const merged = {
      ...head,
      open_price: quote.open ?? head.open_price ?? last,
      high_price: Math.max(...highs),
      low_price: Math.min(...lows),
      close_price: last,
      daily_change_pct: changePct ?? head.daily_change_pct,
    }
    return [merged, ...pricesDesc.slice(1)]
  }

  if (!allowAppend) return pricesDesc

  const open = quote.open ?? last
  return [
    {
      date: today,
      open_price: open,
      high_price: Math.max(quote.high ?? last, open, last),
      low_price: Math.min(quote.low ?? last, open, last),
      close_price: last,
      volume: null,
      daily_change_pct: changePct,
    },
    ...pricesDesc,
  ]
}

/**
 * DB 종가 기준 주간 수익률(%)을 실시간 정규장 체결가 기준으로 환산한다(NXT 장 밖 가격 제외).
 *
 * 기준가(7일 전 종가)는 그대로 두고 현재가만 바꾼다: (1 + w) × (현재가 / DB 최신 종가) − 1.
 * DB 최신 행이 오늘이고 오늘 체결 시세가 있을 때만 환산한다 — 최신 행이 전일이면 그 주간
 * 수익률은 기준일 자체가 하루 밀려 있어 현재가만 바꾸면 기준이 섞인다.
 *
 * @param {number|null} weeklyReturn - DB 종가 기준 주간 수익률(%)
 * @param {Object} latestRow - DB 최신 일봉 행 {date, close_price}
 * @param {Object} quote - 실시간 시세
 * @returns {number|null}
 */
export function liveWeeklyReturn(weeklyReturn, latestRow, quote) {
  if (weeklyReturn == null || !latestRow?.close_price) return weeklyReturn
  const last = regularLast(quote)
  if (latestRow.date !== todayKst() || last == null) return weeklyReturn
  return ((1 + weeklyReturn / 100) * (last / latestRow.close_price) - 1) * 100
}

/**
 * 분봉 가격 배열(스파크라인)의 끝을 실시간 최신 체결가로 이어 붙인다(대시보드 히트맵 미니그래프).
 * 히트맵 셀의 현재가(quote.last)와 끝점이 같도록 정규장뿐 아니라 NXT 개장 전·애프터 체결가도
 * 그 체결 분 자리에 붙인다(분봉도 개장 전·애프터 구간을 포함한다).
 *
 * 분봉 이력은 1분 주기로 수집하므로, 그 사이 분이 바뀌면 마지막 분봉은 이미 지난 분의 값이다.
 * 그때도 끝점을 덮어쓰면 직전 분 종가가 사라지므로 마지막 체결 시각(quote.updated_at, KST)의 분과 비교한다:
 * - 마지막 분봉과 같은 분(또는 datetime 없음) → 끝점을 현재가로 교체
 * - 마지막 체결이 더 나중 분 → 현재가를 새 점으로 덧붙임
 * - 마지막 체결이 더 이른 분(분봉이 더 새로움, 예: 09:00 분봉이 들어왔는데 시세는 아직 개장 전 체결) → 그대로
 * 현재 시각이 아니라 체결 시각을 쓰므로 장 마감 뒤에는 같은 가격이 덧붙지 않는다.
 * 오늘 체결 시세가 아니면 분봉 가격을 그대로 돌려준다.
 *
 * @param {Array} bars - [{datetime: 'YYYY-MM-DDTHH:MM:SS', price}] 오래된→최신
 * @param {Object} quote - 실시간 시세 {last, updated_at, ...}
 * @returns {number[]}
 */
export function mergeLiveSparkline(bars, quote) {
  const prices = (Array.isArray(bars) ? bars : []).map((b) => b.price)
  if (!isLiveToday(quote) || quote.last == null) return prices
  const last = quote.last
  if (prices.length === 0) return [last]

  const lastBarMinute = bars[bars.length - 1]?.datetime?.slice(0, 16)
  const tradeMinute = quote.updated_at.slice(0, 16)
  if (!lastBarMinute || tradeMinute === lastBarMinute) {
    return [...prices.slice(0, -1), last]
  }
  if (tradeMinute < lastBarMinute) return prices
  return [...prices, last]
}

/**
 * 한국 정규장 시간(KST 평일 09:00~15:30)인지. 실시간 상태 배지가 "체결 없음"을 이상으로
 * 볼지(장중) 정상으로 볼지(장 외)를 가르는 데 쓴다. 공휴일은 고려하지 않는다.
 * @param {Date} [now]
 * @returns {boolean}
 */
export function isKrxRegularSession(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now)
  const get = (type) => parts.find((p) => p.type === type)?.value
  if (['Sat', 'Sun'].includes(get('weekday'))) return false
  const hour = Number(get('hour')) % 24
  const minutes = hour * 60 + Number(get('minute'))
  return minutes >= 9 * 60 && minutes <= 15 * 60 + 30
}

const kstClock = (date) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Seoul', weekday: 'short',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(date)
  const get = (type) => parts.find((p) => p.type === type)?.value
  const seconds = (Number(get('hour')) % 24) * 3600 + Number(get('minute')) * 60 + Number(get('second'))
  return { weekday: get('weekday'), seconds }
}

const REGULAR_START_SEC = 9 * 3600            // 09:00:00
const REGULAR_END_SEC = 15 * 3600 + 30 * 60 + 59  // 15:30:59 (종가 단일가 체결 포함)
const NXT_PRE_START_SEC = 8 * 3600             // 08:00:00 NXT 프리마켓 시작
const NXT_AFTER_END_SEC = 20 * 3600            // 20:00:00 NXT 애프터마켓 종료

/**
 * 체결 시각(KST)이 속한 구간: 'pre'(09:00 전) | 'regular'(09:00:00~15:30:59) | 'after'.
 * 백엔드 app/timeutil.py `trade_session`과 같은 경계다(바꿀 때 함께 바꿀 것).
 * @param {Date} date
 * @returns {'pre'|'regular'|'after'}
 */
export function tradeSession(date) {
  const { seconds } = kstClock(date)
  if (seconds < REGULAR_START_SEC) return 'pre'
  if (seconds <= REGULAR_END_SEC) return 'regular'
  return 'after'
}

/**
 * 상세 화면이 분봉을 자주 갱신할 시간대인지: 평일 08:00~20:00(KST, 20:00대 1분 포함).
 * NXT 개장 전(08:00~) + 정규장 + 장 마감 뒤 애프터(~20:00)를 합친 구간이다. 공휴일은 고려하지 않는다.
 * @param {Date} [now]
 * @returns {boolean}
 */
export function isIntradayRefreshWindow(now = new Date()) {
  const { weekday, seconds } = kstClock(now)
  if (['Sat', 'Sun'].includes(weekday)) return false
  const minutes = Math.floor(seconds / 60)
  return minutes >= 8 * 60 && minutes <= 20 * 60
}

/**
 * 지금(KST)이 NXT 정규장 밖 거래 시간대인지: 평일 08:00~09:00이면 'pre', 15:30:59 뒤~20:00 전이면
 * 'after', 그 밖(정규장·밤 20:00~아침 08:00·주말)은 null. 공휴일은 고려하지 않는다.
 * @param {Date} [now]
 * @returns {'pre'|'after'|null}
 */
export function nxtExtendedSession(now = new Date()) {
  const { weekday, seconds } = kstClock(now)
  if (['Sat', 'Sun'].includes(weekday)) return null
  if (seconds >= NXT_PRE_START_SEC && seconds < REGULAR_START_SEC) return 'pre'
  if (seconds > REGULAR_END_SEC && seconds < NXT_AFTER_END_SEC) return 'after'
  return null
}

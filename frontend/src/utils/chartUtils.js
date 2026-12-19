/**
 * 차트 유틸리티 함수 모음
 */

import { MAX_CHART_POINTS } from '../constants'

/**
 * 대용량 데이터 샘플링 함수
 * 1000개 이상의 데이터 포인트가 있을 때 매 n번째 포인트만 선택하여 성능 최적화
 *
 * @param {Array} data - 원본 데이터 배열
 * @param {number} maxPoints - 최대 표시할 포인트 수 (기본값: MAX_CHART_POINTS)
 * @returns {Array} - 샘플링된 데이터 배열
 */
export function sampleData(data, maxPoints = MAX_CHART_POINTS) {
  if (!data || data.length === 0) return []
  if (data.length <= maxPoints) return data

  // 샘플링 간격 계산
  const interval = Math.ceil(data.length / maxPoints)

  // 매 interval번째 포인트만 선택 (첫 번째와 마지막은 항상 포함)
  const sampledData = []
  for (let i = 0; i < data.length; i += interval) {
    sampledData.push(data[i])
  }

  // 마지막 포인트가 포함되지 않았다면 추가
  if (sampledData[sampledData.length - 1] !== data[data.length - 1]) {
    sampledData.push(data[data.length - 1])
  }

  return sampledData
}

/**
 * 데이터 검증 유틸리티
 * 차트 데이터의 유효성을 검증하고 문제가 있으면 에러 메시지 반환
 *
 * @param {Array} data - 검증할 데이터
 * @param {Array} requiredFields - 필수 필드 목록
 * @returns {Object} { isValid: boolean, error: string }
 */
export function validateChartData(data, requiredFields = []) {
  if (!data) {
    return { isValid: false, error: '데이터가 없습니다' }
  }

  if (!Array.isArray(data)) {
    return { isValid: false, error: '데이터 형식이 올바르지 않습니다 (배열이 아님)' }
  }

  if (data.length === 0) {
    return { isValid: false, error: '데이터가 비어있습니다' }
  }

  // 필수 필드 검증
  if (requiredFields.length > 0) {
    const firstItem = data[0]
    const missingFields = requiredFields.filter(field => !(field in firstItem))

    if (missingFields.length > 0) {
      return {
        isValid: false,
        error: `필수 필드가 누락되었습니다: ${missingFields.join(', ')}`
      }
    }
  }

  return { isValid: true, error: null }
}

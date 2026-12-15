import { describe, it, expect, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { renderWithProviders, screen, waitFor, within } from '../../test/utils'
import { server } from '../../test/mocks/server'
import TransactionManagementModal from './TransactionManagementModal'
import ToastContainer from '../common/ToastContainer'

const BASE_URL = 'http://localhost:8000/api'
const stock = { ticker: '005930', name: '삼성전자', purchase_price: 75000, quantity: 20 }

describe('TransactionManagementModal 컴포넌트', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('빈 거래내역이면 안내 문구를 표시한다', async () => {
    renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByText('등록된 거래내역이 없습니다.')).toBeInTheDocument()
    })
    expect(screen.getByText(/삼성전자/)).toBeInTheDocument()
  })

  it('현재 평단가·보유수량 요약을 표시한다', async () => {
    renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByText('75,000원')).toBeInTheDocument()
      expect(screen.getByText('20주')).toBeInTheDocument()
    })
  })

  it('거래내역 목록을 표시한다', async () => {
    server.use(
      http.get(`${BASE_URL}/settings/stocks/:ticker/transactions`, () =>
        HttpResponse.json([
          { id: 1, ticker: '005930', transaction_type: 'BUY', transaction_date: '2026-01-10', price: 70000, quantity: 10, realized_pnl: null, note: null },
          { id: 2, ticker: '005930', transaction_type: 'SELL', transaction_date: '2026-02-10', price: 90000, quantity: 4, realized_pnl: 80000, note: null },
        ])
      )
    )

    renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByRole('table')).toBeInTheDocument()
    })
    const table = within(screen.getByRole('table'))
    expect(table.getByText('2026-01-10')).toBeInTheDocument()
    expect(table.getByText('2026-02-10')).toBeInTheDocument()
    expect(table.getByText('매수')).toBeInTheDocument()
    expect(table.getByText('매도')).toBeInTheDocument()
    expect(table.getByText('80,000')).toBeInTheDocument() // 실현손익
  })

  it('필수 입력값이 없으면 거래를 추가하지 않고 에러를 표시한다', async () => {
    const user = userEvent.setup()
    renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByText('등록된 거래내역이 없습니다.')).toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: '추가' }))

    await waitFor(() => {
      expect(screen.getByText('날짜·가격·수량을 모두 입력하세요.')).toBeInTheDocument()
    })
  })

  it('초과 매도 등 400 응답을 폼 위에 인라인으로 표시한다', async () => {
    const user = userEvent.setup()
    server.use(
      http.post(`${BASE_URL}/settings/stocks/:ticker/transactions`, () =>
        new HttpResponse(JSON.stringify({ detail: '보유 수량을 초과합니다' }), { status: 400 })
      )
    )

    renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByText('등록된 거래내역이 없습니다.')).toBeInTheDocument()
    })

    await user.type(screen.getByLabelText('날짜 연'), '2026')
    await user.type(screen.getByLabelText('날짜 월'), '03')
    await user.type(screen.getByLabelText('날짜 일'), '01')
    await user.type(screen.getByLabelText('가격(원)'), '90000')
    await user.type(screen.getByLabelText('수량'), '100')
    await user.click(screen.getByRole('button', { name: '추가' }))

    await waitFor(() => {
      expect(screen.getByText('보유 수량을 초과합니다')).toBeInTheDocument()
    })
  })

  it('날짜를 연 → Tab → 월 → Tab → 일로 입력하고 Tab을 누르면 가격 칸으로 가며, 그 날짜로 거래를 보낸다', async () => {
    const user = userEvent.setup()
    let posted = null
    server.use(
      http.post(`${BASE_URL}/settings/stocks/:ticker/transactions`, async ({ request }) => {
        posted = await request.json()
        return HttpResponse.json({ id: 9, ...posted }, { status: 201 })
      })
    )

    renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByText('등록된 거래내역이 없습니다.')).toBeInTheDocument()
    })

    await user.click(screen.getByLabelText('날짜 연'))
    await user.keyboard('2026')
    await user.tab()
    await user.keyboard('12')
    await user.tab()
    await user.keyboard('14')
    await user.tab()
    expect(screen.getByLabelText('가격(원)')).toHaveFocus()

    await user.keyboard('10065')
    await user.tab()
    await user.keyboard('10')
    await user.click(screen.getByRole('button', { name: '추가' }))

    await waitFor(() => {
      expect(posted).not.toBeNull()
    })
    expect(posted.transaction_date).toBe('2026-12-14')
    // 추가 후 폼이 초기화되면 날짜 칸도 비워진다.
    await waitFor(() => {
      expect(screen.getByLabelText('날짜 연')).toHaveValue('')
    })
  })

  describe('잘못되거나 덜 입력된 날짜로 추가하면 날짜 안내를 띄우고 요청을 보내지 않는다', () => {
    const fillAndSubmit = async (user, { y, m, d }) => {
      if (y) await user.type(screen.getByLabelText('날짜 연'), y)
      if (m) await user.type(screen.getByLabelText('날짜 월'), m)
      if (d) await user.type(screen.getByLabelText('날짜 일'), d)
      await user.type(screen.getByLabelText('가격(원)'), '10000')
      await user.type(screen.getByLabelText('수량'), '5')
      await user.click(screen.getByRole('button', { name: '추가' }))
    }

    const setup = async () => {
      const calls = { post: 0 }
      server.use(
        http.post(`${BASE_URL}/settings/stocks/:ticker/transactions`, () => {
          calls.post++
          return HttpResponse.json({}, { status: 201 })
        })
      )
      renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)
      await waitFor(() => {
        expect(screen.getByText('등록된 거래내역이 없습니다.')).toBeInTheDocument()
      })
      return calls
    }

    // 날짜 문제는 칸 아래 짧은 문구 한 곳에서만 보여야 한다(폼 아래 긴 문구·'모두 입력' 안내 없이).
    const expectDateProblemShownOnce = (hint, pattern) => {
      expect(screen.getByText(hint)).toBeVisible()
      expect(screen.getAllByText(pattern)).toHaveLength(1)
      expect(screen.queryByText('날짜·가격·수량을 모두 입력하세요.')).not.toBeInTheDocument()
      // 포커스를 날짜 칸으로 옮겨, 화면 낭독기가 연결된 문구를 바로 읽게 한다.
      expect(screen.getByLabelText('날짜 연')).toHaveFocus()
      expect(screen.getByLabelText('날짜 연')).toHaveAccessibleDescription(hint)
    }

    it('없는 날짜(2026-02-30)', async () => {
      const user = userEvent.setup()
      const calls = await setup()
      await fillAndSubmit(user, { y: '2026', m: '02', d: '30' })

      await waitFor(() => expectDateProblemShownOnce('없는 날짜입니다', /없는 날짜/))
      expect(screen.getByRole('group', { name: '날짜' })).toHaveAttribute('data-status', 'invalid')
      expect(calls.post).toBe(0)
    })

    it('연도 3자리', async () => {
      const user = userEvent.setup()
      const calls = await setup()
      await fillAndSubmit(user, { y: '202', m: '12', d: '14' })

      await waitFor(() => expectDateProblemShownOnce('연도 4자리·월·일을 모두 입력하세요', /입력하세요/))
      expect(screen.getByRole('group', { name: '날짜' })).toHaveAttribute('data-status', 'incomplete')
      expect(calls.post).toBe(0)
    })

    it('일 칸이 빔', async () => {
      const user = userEvent.setup()
      const calls = await setup()
      await fillAndSubmit(user, { y: '2026', m: '12' })

      await waitFor(() => expectDateProblemShownOnce('연도 4자리·월·일을 모두 입력하세요', /입력하세요/))
      expect(calls.post).toBe(0)
    })

    it('날짜 칸을 벗어나지 않고 Enter로 제출해도 덜 입력 문구를 드러낸다', async () => {
      const user = userEvent.setup()
      const calls = await setup()
      await user.type(screen.getByLabelText('가격(원)'), '10000')
      await user.type(screen.getByLabelText('수량'), '5')
      await user.click(screen.getByLabelText('날짜 연'))
      await user.keyboard('2026')
      await user.tab()
      await user.keyboard('12')
      expect(screen.queryByText('연도 4자리·월·일을 모두 입력하세요')).not.toBeInTheDocument() // 입력 중엔 숨김
      await user.keyboard('{Enter}')

      await waitFor(() => expectDateProblemShownOnce('연도 4자리·월·일을 모두 입력하세요', /입력하세요/))
      expect(calls.post).toBe(0)
    })

    it('날짜를 고치면 안내가 다음 추가를 누르기 전에 바로 사라진다', async () => {
      const user = userEvent.setup()
      const calls = await setup()
      await fillAndSubmit(user, { y: '2026', m: '02', d: '30' })
      expect(await screen.findByText('없는 날짜입니다')).toBeVisible()

      const dayInput = screen.getByLabelText('날짜 일')
      await user.clear(dayInput)
      await user.type(dayInput, '28')

      expect(screen.queryByText(/없는 날짜/)).not.toBeInTheDocument()
      expect(calls.post).toBe(0) // 추가는 누르지 않았다
    })

    it('날짜가 아닌 다른 칸(수량·메모·유형)을 바꿔도 안내가 사라진다', async () => {
      const user = userEvent.setup()
      await setup()
      const formError = '날짜·가격·수량을 모두 입력하세요.'

      await user.click(screen.getByRole('button', { name: '추가' }))
      expect(await screen.findByText(formError)).toBeInTheDocument()
      await user.type(screen.getByLabelText('수량'), '1')
      expect(screen.queryByText(formError)).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: '추가' }))
      expect(await screen.findByText(formError)).toBeInTheDocument()
      await user.type(screen.getByPlaceholderText('메모(선택)'), 'a')
      expect(screen.queryByText(formError)).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: '추가' }))
      expect(await screen.findByText(formError)).toBeInTheDocument()
      await user.selectOptions(screen.getByDisplayValue('매수'), 'SELL')
      expect(screen.queryByText(formError)).not.toBeInTheDocument()
    })

    it('날짜를 아예 비우면 기존처럼 모두 입력하라고 안내한다', async () => {
      const user = userEvent.setup()
      const calls = await setup()
      await fillAndSubmit(user, {})

      expect(await screen.findByText('날짜·가격·수량을 모두 입력하세요.')).toBeInTheDocument()
      expect(calls.post).toBe(0)
    })
  })

  it('수정 행에서 없는 날짜로 저장하면 칸 아래 문구로만 알리고 요청을 보내지 않는다', async () => {
    const user = userEvent.setup()
    let putCalled = false
    server.use(
      http.get(`${BASE_URL}/settings/stocks/:ticker/transactions`, () =>
        HttpResponse.json([
          { id: 1, ticker: '005930', transaction_type: 'BUY', transaction_date: '2026-01-10', price: 70000, quantity: 10, realized_pnl: null, note: null },
        ])
      ),
      http.put(`${BASE_URL}/settings/stocks/transactions/:id`, () => {
        putCalled = true
        return HttpResponse.json({})
      })
    )

    // 토스트가 따로 뜨지 않는지(같은 문제를 두 번 알리지 않는지)도 보려고 ToastContainer를 함께 그린다.
    renderWithProviders(
      <>
        <TransactionManagementModal stock={stock} onClose={vi.fn()} />
        <ToastContainer />
      </>
    )
    await waitFor(() => {
      expect(screen.getByRole('table')).toBeInTheDocument()
    })
    await user.click(within(screen.getByRole('table')).getByRole('button', { name: '수정' }))

    const dayInput = screen.getByLabelText('거래 날짜 수정 일')
    await user.clear(dayInput)
    await user.type(dayInput, '32')
    await user.click(screen.getByRole('button', { name: '저장' }))

    await waitFor(() => {
      expect(screen.getByLabelText('거래 날짜 수정 연')).toHaveFocus()
    })
    expect(screen.getAllByText(/없는 날짜/)).toHaveLength(1) // 칸 아래 문구 하나만, 토스트 없음
    expect(screen.getByLabelText('거래 날짜 수정 연')).toHaveAccessibleDescription('없는 날짜입니다')
    expect(screen.getByLabelText('거래 날짜 수정 일')).toBeInTheDocument() // 편집 행 유지
    expect(putCalled).toBe(false)
  })

  it('거래 수정 행에는 기존 날짜가 연·월·일 칸에 채워진다', async () => {
    const user = userEvent.setup()
    server.use(
      http.get(`${BASE_URL}/settings/stocks/:ticker/transactions`, () =>
        HttpResponse.json([
          { id: 1, ticker: '005930', transaction_type: 'BUY', transaction_date: '2026-01-10', price: 70000, quantity: 10, realized_pnl: null, note: null },
        ])
      )
    )

    renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByRole('table')).toBeInTheDocument()
    })
    await user.click(within(screen.getByRole('table')).getByRole('button', { name: '수정' }))

    expect(screen.getByLabelText('거래 날짜 수정 연')).toHaveValue('2026')
    expect(screen.getByLabelText('거래 날짜 수정 월')).toHaveValue('01')
    expect(screen.getByLabelText('거래 날짜 수정 일')).toHaveValue('10')
  })

  it('거래를 수정하면 저장 후 편집 행이 닫힌다', async () => {
    const user = userEvent.setup()
    server.use(
      http.get(`${BASE_URL}/settings/stocks/:ticker/transactions`, () =>
        HttpResponse.json([
          { id: 1, ticker: '005930', transaction_type: 'BUY', transaction_date: '2026-01-10', price: 70000, quantity: 10, realized_pnl: null, note: null },
        ])
      )
    )

    renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByRole('table')).toBeInTheDocument()
    })

    await user.click(within(screen.getByRole('table')).getByRole('button', { name: '수정' }))

    // 편집 행의 가격 입력(고유 aria-label — 생성 폼의 '가격(원)'과 충돌하지 않음)
    const priceInput = screen.getByLabelText('거래 가격 수정')
    await user.clear(priceInput)
    await user.type(priceInput, '72000')

    await user.click(screen.getByRole('button', { name: '저장' }))

    await waitFor(() => {
      expect(screen.queryByLabelText('거래 가격 수정')).not.toBeInTheDocument()
    })
  })

  it('가격·수량 없이 저장을 시도하면 거부되고 요청을 보내지 않는다', async () => {
    const user = userEvent.setup()
    let putCalled = false
    server.use(
      http.get(`${BASE_URL}/settings/stocks/:ticker/transactions`, () =>
        HttpResponse.json([
          { id: 1, ticker: '005930', transaction_type: 'BUY', transaction_date: '2026-01-10', price: 70000, quantity: 10, realized_pnl: null, note: null },
        ])
      ),
      http.put(`${BASE_URL}/settings/stocks/transactions/:id`, () => {
        putCalled = true
        return HttpResponse.json({})
      })
    )

    renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByRole('table')).toBeInTheDocument()
    })

    await user.click(within(screen.getByRole('table')).getByRole('button', { name: '수정' }))
    const priceInput = screen.getByLabelText('거래 가격 수정')
    await user.clear(priceInput)
    await user.click(screen.getByRole('button', { name: '저장' }))

    // 편집 행이 그대로 남아 있어야 한다(저장이 거부됨).
    expect(screen.getByLabelText('거래 가격 수정')).toBeInTheDocument()
    expect(putCalled).toBe(false)
  })

  it('거래를 삭제하면 목록에서 제거된다', async () => {
    const user = userEvent.setup()
    let rows = [
      { id: 1, ticker: '005930', transaction_type: 'BUY', transaction_date: '2026-01-10', price: 70000, quantity: 10, realized_pnl: null, note: null },
    ]
    server.use(
      http.get(`${BASE_URL}/settings/stocks/:ticker/transactions`, () => HttpResponse.json(rows)),
      http.delete(`${BASE_URL}/settings/stocks/transactions/:id`, ({ params }) => {
        rows = rows.filter((r) => r.id !== Number(params.id))
        return new HttpResponse(null, { status: 204 })
      })
    )

    renderWithProviders(<TransactionManagementModal stock={stock} onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByRole('table')).toBeInTheDocument()
    })

    await user.click(within(screen.getByRole('table')).getByRole('button', { name: '삭제' }))

    await waitFor(() => {
      expect(screen.getByText('등록된 거래내역이 없습니다.')).toBeInTheDocument()
    })
  })

  it('닫기 버튼 클릭 시 onClose가 호출된다', async () => {
    const onClose = vi.fn()
    const user = userEvent.setup()
    renderWithProviders(<TransactionManagementModal stock={stock} onClose={onClose} />)

    await waitFor(() => {
      expect(screen.getByText('등록된 거래내역이 없습니다.')).toBeInTheDocument()
    })

    // 헤더의 X 닫기 버튼 (svg만 있는 버튼)
    const closeButtons = screen.getAllByRole('button')
    const xButton = closeButtons.find((b) => b.querySelector('svg path[d^="M6 18L18 6"]'))
    await user.click(xButton)

    expect(onClose).toHaveBeenCalled()
  })
})

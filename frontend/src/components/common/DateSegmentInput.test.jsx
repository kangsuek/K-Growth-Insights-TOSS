import { describe, it, expect, vi } from 'vitest'
import { createRef, useState } from 'react'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import DateSegmentInput from './DateSegmentInput'

// 부모가 value를 상태로 들고 있는 실제 사용 형태로 감싼다.
function Harness({ initial = '', onChange = () => {} }) {
  const [value, setValue] = useState(initial)
  return (
    <>
      <DateSegmentInput
        label="날짜"
        value={value}
        onChange={(iso) => { setValue(iso); onChange(iso) }}
      />
      <input aria-label="다음 칸" />
      <button type="button" onClick={() => setValue('')}>초기화</button>
      <button type="button" onClick={() => setValue('2025-07-04')}>불러오기</button>
      <output data-testid="value">{value}</output>
    </>
  )
}

const year = () => screen.getByLabelText('날짜 연')
const month = () => screen.getByLabelText('날짜 월')
const day = () => screen.getByLabelText('날짜 일')

describe('DateSegmentInput', () => {
  it('연 → Tab → 월 → Tab → 일 순서로 입력하면 ISO 날짜가 된다', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)

    await user.click(year())
    await user.keyboard('2026')
    await user.tab()
    expect(month()).toHaveFocus()
    await user.keyboard('12')
    await user.tab()
    expect(day()).toHaveFocus()
    await user.keyboard('14')
    await user.tab()

    expect(screen.getByLabelText('다음 칸')).toHaveFocus()
    expect(onChange).toHaveBeenLastCalledWith('2026-12-14')
    expect(screen.getByTestId('value')).toHaveTextContent('2026-12-14')
  })

  it('월에 두 자리를 쳐도 일 칸으로 저절로 넘어가지 않는다', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(month())
    await user.keyboard('12')
    expect(month()).toHaveFocus()
    expect(month()).toHaveValue('12')
    expect(day()).toHaveValue('')
  })

  it('달력 버튼은 Tab 순서에서 빠져 있다', () => {
    render(<Harness />)
    expect(screen.getByRole('button', { name: '날짜 달력에서 선택' })).toHaveAttribute('tabindex', '-1')
  })

  it('한 자리 월·일은 칸을 벗어나면 두 자리로 맞춘다', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(year())
    await user.keyboard('2026')
    await user.tab()
    await user.keyboard('3')
    await user.tab()
    await user.keyboard('5')
    await user.tab()

    expect(month()).toHaveValue('03')
    expect(day()).toHaveValue('05')
    expect(screen.getByTestId('value')).toHaveTextContent('2026-03-05')
  })

  it('숫자가 아닌 문자는 무시하고 자리수를 넘기지 않는다', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(year())
    await user.keyboard('20a2-6')
    expect(year()).toHaveValue('2026')
    await user.keyboard('7')
    expect(year()).toHaveValue('2026')
  })

  it('없는 날짜는 값을 비우고 잘못된 입력으로 표시한다', async () => {
    const user = userEvent.setup()
    render(<Harness initial="2026-02-10" />)

    await user.clear(day())
    await user.type(day(), '30')

    expect(screen.getByTestId('value')).toHaveTextContent('')
    expect(screen.getByRole('group', { name: '날짜' })).toHaveAttribute('aria-invalid', 'true')
  })

  it('덜 입력된 날짜는 입력 중에는 표시하지 않고, 칸 묶음을 벗어나면 표시한다', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const group = screen.getByRole('group', { name: '날짜' })

    await user.click(year())
    await user.keyboard('202')
    await user.tab() // 연 → 월: 아직 날짜 칸 안
    expect(group).not.toHaveAttribute('aria-invalid')

    await user.tab() // 월 → 일
    await user.tab() // 일 → 다음 칸: 날짜 칸을 벗어남
    expect(screen.getByLabelText('다음 칸')).toHaveFocus()
    expect(group).toHaveAttribute('aria-invalid', 'true')
    expect(group).toHaveAttribute('data-status', 'incomplete')
    // 색이 아니라 보이는 문구로 이유를 알리고, 칸 묶음·각 칸의 설명(aria-describedby)으로 잇는다.
    expect(screen.getByText('연도 4자리·월·일을 모두 입력하세요')).toBeVisible()
    expect(group).toHaveAccessibleDescription('연도 4자리·월·일을 모두 입력하세요')
    expect(year()).toHaveAccessibleDescription('연도 4자리·월·일을 모두 입력하세요')
    expect(year()).toHaveAttribute('aria-invalid', 'true')
  })

  it('없는 날짜는 칸을 벗어나기 전에도 바로 표시한다', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const group = screen.getByRole('group', { name: '날짜' })

    await user.click(year())
    await user.keyboard('2026')
    await user.tab()
    await user.keyboard('02')
    await user.tab()
    await user.keyboard('30')

    expect(day()).toHaveFocus()
    expect(group).toHaveAttribute('data-status', 'invalid')
    expect(screen.getByText('없는 날짜입니다')).toBeVisible()
    expect(group).toHaveAccessibleDescription('없는 날짜입니다')
    // 지금 입력 중인 칸에 포커스가 있어도 낭독기가 이유를 읽을 수 있다.
    expect(day()).toHaveAccessibleDescription('없는 날짜입니다')
    expect(day()).toHaveAttribute('aria-invalid', 'true')
  })

  it('문제가 없으면 안내 문구도, 설명 연결도, aria-invalid도 없다', async () => {
    const user = userEvent.setup()
    render(<Harness initial="2026-02-10" />)
    const group = screen.getByRole('group', { name: '날짜' })

    expect(group).not.toHaveAttribute('aria-describedby')
    expect(year()).not.toHaveAttribute('aria-invalid')

    // 없는 날짜 → 표시 → 다시 고치면 문구와 연결이 함께 사라진다.
    await user.clear(day())
    await user.type(day(), '30')
    expect(screen.getByText('없는 날짜입니다')).toBeInTheDocument()
    await user.clear(day())
    await user.type(day(), '28')
    expect(screen.queryByText('없는 날짜입니다')).not.toBeInTheDocument()
    expect(group).not.toHaveAttribute('aria-describedby')
    expect(day()).not.toHaveAttribute('aria-invalid')
  })

  it('안내 문구 자리는 aria-live로 항상 있어, 문구가 생기면 낭독기가 읽는다', () => {
    const { container } = render(<Harness />)
    expect(container.querySelector('[aria-live="polite"]')).toBeInTheDocument()
  })

  it('ref.revealProblem()은 칸을 벗어나기 전의 덜 입력도 드러내고 연도 칸으로 포커스를 옮긴다', async () => {
    const user = userEvent.setup()
    const ref = createRef()
    render(<DateSegmentInput ref={ref} label="날짜" value="" onChange={() => {}} />)

    await user.click(day())
    await user.keyboard('14')
    expect(screen.queryByText('연도 4자리·월·일을 모두 입력하세요')).not.toBeInTheDocument()

    act(() => ref.current.revealProblem())

    expect(screen.getByText('연도 4자리·월·일을 모두 입력하세요')).toBeVisible()
    expect(year()).toHaveFocus()
    expect(year()).toHaveAccessibleDescription('연도 4자리·월·일을 모두 입력하세요')
  })

  it('정상·빈 날짜에서 revealProblem()을 불러도 아무 문구도 띄우지 않는다', () => {
    const ref = createRef()
    render(<DateSegmentInput ref={ref} label="날짜" value="2026-12-14" onChange={() => {}} />)
    act(() => ref.current.revealProblem())
    expect(screen.getByRole('group', { name: '날짜' })).not.toHaveAttribute('data-status')
  })

  it('상태가 바뀔 때마다 onStatusChange로 알린다', async () => {
    const user = userEvent.setup()
    const onStatusChange = vi.fn()
    render(<DateSegmentInput label="날짜" value="" onChange={() => {}} onStatusChange={onStatusChange} />)

    expect(onStatusChange).toHaveBeenLastCalledWith('empty')
    await user.click(year())
    await user.keyboard('2026')
    expect(onStatusChange).toHaveBeenLastCalledWith('incomplete')
    await user.tab()
    await user.keyboard('2')
    await user.tab()
    await user.keyboard('30')
    expect(onStatusChange).toHaveBeenLastCalledWith('invalid')
    await user.clear(day())
    await user.type(day(), '28')
    expect(onStatusChange).toHaveBeenLastCalledWith('valid')
  })

  it('부모가 값을 비우면 덜 입력 표시도 함께 사라진다', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const group = screen.getByRole('group', { name: '날짜' })

    await user.click(year())
    await user.keyboard('20')
    await user.click(screen.getByLabelText('다음 칸'))
    expect(group).toHaveAttribute('data-status', 'incomplete')

    // 값이 이미 ''라 초기화는 칸을 다시 채우지 않는다 — 다른 날짜를 불러온 뒤 비워 확인한다.
    await user.click(screen.getByRole('button', { name: '불러오기' }))
    await user.click(screen.getByRole('button', { name: '초기화' }))
    expect(year()).toHaveValue('')
    expect(group).not.toHaveAttribute('data-status')
  })

  it('입력 도중(아직 날짜가 아닐 때)에는 칸이 지워지지 않는다', async () => {
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(year())
    await user.keyboard('2026')
    await user.tab()
    await user.keyboard('1')

    expect(screen.getByTestId('value')).toHaveTextContent('')
    expect(year()).toHaveValue('2026')
    expect(month()).toHaveValue('1')
  })

  it('부모가 값을 바꾸면(초기화·기존 날짜 불러오기) 칸을 다시 채운다', async () => {
    const user = userEvent.setup()
    render(<Harness initial="2026-01-10" />)

    expect(year()).toHaveValue('2026')
    expect(month()).toHaveValue('01')
    expect(day()).toHaveValue('10')

    await user.click(screen.getByRole('button', { name: '초기화' }))
    expect(year()).toHaveValue('')
    expect(month()).toHaveValue('')
    expect(day()).toHaveValue('')

    await user.click(screen.getByRole('button', { name: '불러오기' }))
    expect(year()).toHaveValue('2025')
    expect(month()).toHaveValue('07')
    expect(day()).toHaveValue('04')
  })
})

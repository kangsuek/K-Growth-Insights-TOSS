import { useState } from 'react'
import PageHeader from '../components/common/PageHeader'
import LumpSumSimulation from '../components/simulation/LumpSumSimulation'
import DCASimulation from '../components/simulation/DCASimulation'
import PortfolioSimulation from '../components/simulation/PortfolioSimulation'

const TABS = [
  { key: 'lump-sum', label: '일시 투자' },
  { key: 'dca', label: '적립식 투자' },
  { key: 'portfolio', label: '포트폴리오' },
]

export default function Simulation() {
  const [activeTab, setActiveTab] = useState('lump-sum')

  return (
    <div className="animate-fadeIn">
      {/* 다른 메뉴와 같은 페이지 머리(제목 크기·간격 통일) */}
      <PageHeader
        title="시뮬레이션"
        subtitle={<>과거 데이터 기반 투자 시뮬레이션 — &quot;그때 샀다면?&quot;</>}
      />

      {/* 머리 아래 여백은 PageHeader(mb-8)가 맡고, 그 아래만 space-y로 띄운다 —
          머리까지 space-y에 넣으면 두 여백이 겹쳐 탭이 멀리 떨어진다. */}
      <div className="space-y-6">
        {/* 탭 — 종목 발굴 화면과 같은 버튼형(세그먼트) 탭 */}
        <nav className="inline-flex gap-1 bg-gray-100 dark:bg-gray-800 rounded-lg p-1" aria-label="시뮬레이션 탭">
          {TABS.map(tab => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              aria-pressed={activeTab === tab.key}
              className={`px-4 py-2 text-sm font-medium rounded-md transition-all whitespace-nowrap ${
                activeTab === tab.key
                  ? 'bg-white dark:bg-gray-700 text-primary-600 dark:text-primary-400 shadow-sm'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </nav>

        {/* 배당 미반영 고지: 시세 변동만 계산하므로 탭 공통으로 한 번만 안내 */}
        <p className="text-sm text-gray-500 dark:text-gray-400">
          본 시뮬레이션은 시세 변동만 반영하며 배당(분배금)은 포함하지 않습니다.
        </p>

        {/* 탭 컨텐츠 */}
        {activeTab === 'lump-sum' && <LumpSumSimulation />}
        {activeTab === 'dca' && <DCASimulation />}
        {activeTab === 'portfolio' && <PortfolioSimulation />}
      </div>
    </div>
  )
}

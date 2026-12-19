# CLAUDE.md

이 파일은 Claude Code가 이 저장소에서 작업할 때 참고하는 가이드입니다.

## 프로젝트

한국 ETF·주식 분석 앱. K-Growth-Insights(V2, 네이버 API 단일 소스)와 별개의 새 프로젝트로,
**토스증권 Open API를 주 데이터 소스**로 사용한다. V2 폴더는 읽기 참고만 하고 절대 수정하지 않는다.
토스 API 원문 명세: [OpenAPI](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json),
[AsyncAPI(WebSocket)](https://openapi.tossinvest.com/openapi-docs/latest/asyncapi.json).

## 저장소 구조 (2026-09-10 변경)

- **`backend/`, `frontend/`** — 이 저장소의 유일한 앱. V2(`K-Growth-Insights`) 소스코드를 그대로
  복사해 온 뒤(원본 V2 폴더는 절대 수정하지 않는다는 규칙에 따라 복사해서 독립적으로 발전시킴),
  대시보드/ETF상세/포트폴리오/알림 등 전역에 **토스증권 Open API 실시간 시세**를 이식해 주력
  앱이 됐다. V2 원래 기본 포트 `:8000`/`:5173`을 그대로 쓰며, `./run.sh`/`./stop.sh`로 기동/종료한다.
  V2 자체 CI/랜딩페이지(`.github/`, `site/`, `justfile`)는 복사하지 않았다.
  (한때 별도로 `TOSS/backend`, `TOSS/frontend`라는 초기 스캐폴딩이 공존했으나, 실제 기능은 전부
  이 루트 앱 쪽으로 이식이 끝나 2026-09-10 삭제했다 — 더 이상 참고할 필요 없음.)
- **`desktop/`, `build-dmg.sh`** — 루트 `backend/`+`frontend/`를 macOS 데스크톱 앱(dmg)으로
  패키징하는 Electron 셸. V2의 `desktop/`을 이식하되, 나중에 같은 Mac에 V2 실제 데스크톱 앱을
  설치해도 서로 덮어쓰지 않도록 식별자를 분리했다: appId `com.kgrowth.insights.toss`(V2는
  `com.kgrowth.insights`), productName `K-Growth Insights TOSS`(V2는 `K-Growth Insights`),
  Electron 내부 백엔드 포트 `18100`(V2는 `18000`). `./build-dmg.sh --arch arm64|x64|both`로
  빌드하며, 산출물은 `desktop/release/`(gitignore 대상, 커밋 안 됨).
  Developer ID 인증서가 없으면 ad-hoc 서명으로 빌드하고 `release/SHA256SUMS.txt`를 남긴다. Electron fuse
  (`electron-builder.yml` `electronFuses`)로 RunAsNode·NODE_OPTIONS·`--inspect`·file:// 특권을 끄고 asar 무결성
  검사를 켰으므로, **패키지 앱에는 Playwright `_electron`으로 붙을 수 없다**(자동 검증은 개발 모드로, 패키지 앱은
  바이너리를 직접 띄워 로그·`curl 127.0.0.1:18100`으로 확인). 로딩 창도 `app://localhost/__loading__/`으로 열고,
  백엔드 바이트코드 캐시는 `PYTHONPYCACHEPREFIX`로 userData에 둔다(번들 안에 쓰면 서명 봉인이 깨짐).

## 데이터 소스 분담 (실제 구현 기준)

- **토스**: 실시간 체결(WebSocket `trade:kr`), 시가/고가/저가 시딩·정합용 캔들(`/api/v1/candles`,
  1일봉·정규장 1분봉), NXT 개장 전 분봉(같은 1분봉, `services/premarket.py`), 시장 지수(코스피/코스닥) 실시간가
  폴링 및 지수 캔들(`/api/v1/market-indicators/*`)
- **네이버**: 그 외 전부 — 종목 기본정보, 일별 시세, 분봉, 투자자별 매매동향(수급), 종목 카탈로그
  (발굴 유니버스), 펀더멘털(PER/PBR/EPS/BPS/배당/52주), ETF NAV/괴리율/총보수/구성종목, 뉴스, 시장
  지수 일별 차트·분봉
  - 단, **뉴스만** 네이버 개발자센터 API가 아니라 NAVER API HUB(네이버 클라우드 플랫폼,
    `naverapihub.apigw.ntruss.com/search/v1/news`, 헤더 `X-NCP-APIGW-API-KEY-ID`/`X-NCP-APIGW-API-KEY`)를
    쓴다(2026-11 개발자센터 키가 401로 막혀 전환). 키 이름은 `NAVER_CLIENT_ID/SECRET` 그대로지만 값은 NCP 콘솔 발급분이다.
- 초기 계획은 종목 기본정보·카탈로그·호가·매매동향도 토스로 옮길 계획이었지만, 실제로는 위
  세 가지 실시간 경로만 토스로 구현했고 나머지는 전부 네이버에 남았다. 호가·공매도 데이터는
  범위 제외.

### 토스 API 실측 제약 (기능 설계 전 반드시 고려)

- REST 레이트리밋 **계정당 초당 1회** — `toss_client`가 요청 간격을 강제한다. 수천 종목 순회 수집은 불가.
- 액세스 토큰은 클라이언트당 **하나만 유효** — 새로 발급하면 이전 토큰이 무효화된다(테스트용 별도 프로세스 주의).
- WS 구독 선언은 반드시 **배열**(`[{"type":"trade:kr","codes":[...]}]`). 동작하는 타입은 `trade:kr`,
  `trade:us`, `orderbook:kr`뿐이며(2026-10-02 실측, 앱은 `trade:kr`만 사용) **지수 푸시는 없다**
  (그래서 지수는 REST 3초 폴링).
- WS 체결은 시가/고가/저가·전일종가를 주지 않는다 → 틱 누적 + 1일봉 REST 정합으로 quote를 만든다.

## 스택

- 백엔드: **uv** + FastAPI + **SQLite 전용** (`backend/`)
- 프론트엔드: **npm** + React + Vite + recharts + TanStack Query (`frontend/`)

## 명령어

```bash
cd backend && uv sync --extra dev                   # 백엔드 의존성 설치
cd backend && uv run pytest -q                       # 백엔드 테스트 전체
cd backend && uv run uvicorn app.main:app --reload --port 8000  # API(:8000)

cd frontend && npm install                           # 프론트 의존성 설치
cd frontend && npm run dev                            # Vite 개발 서버(:5173)

./sync-desktop-db.sh                                 # 설치된 데스크톱 앱 DB → 개발 환경 DB로 동기화
./sync-desktop-db.sh --to-app                        # 개발 환경 DB → 데스크톱 앱 DB (앱 종료 후)
```

CI: `.github/workflows/ci.yml`이 push(main)·PR마다 백엔드 pytest와 프론트엔드 eslint·vitest를 돌린다(Python 3.13, Node 22).

백엔드+프론트엔드를 한 번에 띄우려면 루트의 `./run.sh`(종료는 `./stop.sh`)를 쓴다.

모바일(휴대폰)에서도 쓰려면 Tailscale로 중계한다: `tailscale serve --bg 5173`(한 번만, 재부팅 후에도 유지,
끄기 `tailscale serve reset`). 그러면 tailnet 기기에서만 `https://<맥 이름>.<tailnet>.ts.net`으로 열리고,
맥 로컬 `http://localhost:5173`과 동시에 쓸 수 있다(run.sh가 두 주소를 함께 출력). 서버는 127.0.0.1에만 바인딩한 채
두고, 실시간 WebSocket은 페이지와 같은 출처의 `/ws`를 Vite가 백엔드로 프록시한다(`services/api.js` `realtimeWsBase`,
`vite.config.js` `allowedHosts: ['.ts.net']`). API_KEY가 없으면 tailnet 안의 기기는 인증 없이 접근하므로
tailnet에 다른 사람을 초대할 때는 API_KEY를 설정할 것.
백엔드는 Host 헤더를 `ALLOWED_HOSTS`(기본 localhost·127.0.0.1·::1)로 검증해 DNS 리바인딩을 막고, 원본 API 키 조회
(`/api/settings/api-keys?raw=true`)는 맥에서 직접 연 화면에서만 허용한다 — Vite 프록시가 원래 Host를 `X-Forwarded-Host`로
넘기고 백엔드 `security.is_local_request`가 `*.ts.net` 경유를 거부한다(휴대폰에선 마스킹 값만 보이고 새 값 저장은 가능).
`/api`의 POST·PUT·PATCH·DELETE는 `X-Requested-With` 헤더가 필수(CSRF 방어, axios 인스턴스가 자동으로 붙임 — 새 HTTP
클라이언트를 만들면 이 헤더를 꼭 넣을 것)이고, `/ws/realtime`은 Origin이 CORS_ORIGINS 또는 접속 Host와 같아야 한다.
데스크톱 앱은 새 창·외부 이동을 모두 막고 http(s) 링크만 기본 브라우저로 연다(`desktop/main.js` `web-contents-created`).

## 아키텍처 (현재)

```
FastAPI (backend/app) ──/api──▶ React+Vite (frontend/src)
  routers/    — etfs, market, scanner, simulation, alerts, settings, news, realtime, data
  services/
    toss_client.py — 토스 Open API 인증(OAuth2 client_credentials, 토큰 캐싱) + REST GET 헬퍼
    realtime.py     — TossRealtimeManager: WS 접속·구독·체결 브로드캐스트·실시간 목표가 알림 트리거
                      (WS 연결 자체는 websockets 라이브러리로 직접 열며, toss_client는 토큰만 공급)
    naver_client.py — 시세/분봉/수급/펀더멘털/뉴스/지수 등 네이버 유지 데이터
    collectors.py, jobs.py — 종목별 수집 + 전체 수집(jobs.exclusive() 락으로 직렬화)
    scheduler.py    — APScheduler 장중 주기 수집·15:40 마감 수집 + 앱 기동 시 보충 수집
    scanner.py, catalog.py, metrics.py — 종목 발굴(카탈로그 수집·지표·검색, 금일 추세 지표 포함)
    alerts.py, simulation.py, comparison.py, insights.py, ai_prompt.py, repository.py 등
```

- **이 앱은 서버가 아니다** — 데스크톱/개발 앱을 켤 때만 백엔드가 떠 있다. 그래서 기동 시
  `scheduler.run_startup_catch_up()`이 백그라운드로 밀린 일별 시세(가장 오래 비어 있는 관심종목 기준)와
  분봉을 보충 수집한 뒤 실시간 매니저에 기준가 재계산을 요청한다. 스케줄러에만 의존하는 기능을 만들지 말 것.
- 실시간 quote(`{symbol, trade_date, open, high, low, last, prev_close, updated_at}`)는 KST 날짜가 바뀌면
  초기화되고, `prev_close`는 DB 오늘자 기준가(KRX 역산 `close/(1+change_pct/100)`) > 토스 전일봉 종가 >
  DB 직전 종가 순으로 매 정합 때 재계산한다. 화면 등락률은 모두 이 기준가 대비다.

프론트엔드는 대시보드/ETF상세/포트폴리오/스캐너/비교/시뮬레이션/알림/설정 8개 페이지로 구성되며,
`useRealtimeMarket()` 훅(WS 기반, 1초 렌더 주기)을 대시보드·ETF상세·포트폴리오·알림 등에서 공유해
확정 배치 시세를 라이브 시세로 우선 대체하는 패턴을 쓴다. 일봉 병합·주간수익률 환산 등 공용 로직은
`frontend/src/utils/realtime.js`(`isLiveToday`, `mergeLiveDailyCandle`, `liveWeeklyReturn`)에 있다 —
오늘 체결이 아닌 quote는 섞지 않는다.

## 작업 규칙

- **주석·커밋 메시지는 한글로 작성한다.** (conventional-commits 접두사는 영어 유지)
- 사용자에게 보여지는 모든 숫자는 천 단위 구분 기호를 사용한다(`toLocaleString('ko-KR')`).
- 백엔드는 **실제 사용하는 엔드포인트만** 유지한다. 미사용 라우트·래퍼는 만들지 않는다.
- **기능 개선/버그 수정은 소스 수정 전 Plan Mode로 계획하고 승인받는다.** 단순 조회성 질문에는 적용하지 않는다.
- **큰 작업은 마일스톤 단위로 쪼갠다.** 구현 → 실제 동작 검증 → 사용자 확인 → 다음 단계.
- **기능 수정 후에는 유닛테스트만으로 끝내지 않고 실제 화면을 띄워 검증한다.** 브라우저 자동화는 Playwright(Electron이면 `_electron`)를 쓰고 osascript는 쓰지 않는다.
- 검증이 끝나면 diff를 리뷰한 뒤 승인 없이 바로 commit + push한다. 단, force push·destructive 작업·민감정보 포함 가능성이 있는 커밋은 예외로 반드시 확인받는다.
- **K-Growth-Insights(V2) 폴더는 절대 수정하지 않는다.** 필요한 로직은 복사해서 이 저장소에 새로 작성한다.
- 커밋 메시지 끝에 다음을 추가한다:
  `Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>`

## 범위 (현재)

V2 전체 기능(대시보드/ETF상세/포트폴리오/스캐너/비교/시뮬레이션/알림/설정) 위에 토스 실시간 시세를
순차 이식 완료: 시장 현황(코스피/코스닥), 오늘의 가격 흐름, ETF 상세 주요 구성자산·최근 가격 정보,
포트폴리오 평가금액/비중/기여도, 목표가 알림(WS 체결 기반 즉시 트리거, 폴백으로 분봉 1분 주기 유지)까지
1초 주기로 실시간 갱신된다(코스피/코스닥 지수는 토스 REST 폴링 3초 주기). 현재가와 함께 등락률·미니차트·
일봉 캔들·RSI/MACD·주간수익률·매입대비 수익률도 같은 1초 주기로 맞춰 움직인다. macOS 데스크톱 앱(dmg) 패키징도 완료.

이후 추가된 것:
- 대시보드 히트맵: 셀 드래그로 순서 변경(카드 그리드와 같은 순서 공유), 미니그래프에 전일 종가 점선
- 대시보드 'ETF 추천' 카드 → '종목 발굴'로 이름 변경
- 앱 기동 시 밀린 데이터 보충 수집, 실시간 quote 날짜 전환·기준가 재계산
- 종목 발굴 '금일 지속 상승' 조건(정규장 분봉 30개 이상, 시가 대비 상승·추세선 R²·장중 MDD·시가 위 체류 비율)과
  분봉만 빠르게 다시 받는 '금일 추세 갱신' 버튼(전체 '데이터 수집'과 같은 진행 상태를 공유, 동시 실행 불가)
- 헤더 실시간 상태 배지(`/api/realtime/status`), 토스 키를 설정 → API 키 화면에서 저장(`api_keys.json`,
  저장 즉시 재연결 — `.env` 없이도 동작), 목표가·신호 알림 데스크톱(OS) 알림(알림 화면에서 켬)
- `/api/data/collect-all`은 백그라운드로 시작하고 즉시 반환 — 결과는 `/collect-progress`의 `result`로 받는다
- 종목 발굴 화면은 진입 시 자동 수집하지 않고, 지표가 오래됐을 때 배너로 수집을 권한다

### NXT 개장 전·애프터 (현재 동작)

- **개장 전(08:00~08:49)**: 토스 1분봉을 `services/premarket.py`가 받아 메모리에 캐시하고 별도 테이블
  `premarket_prices`(확정 표시 `premarket_days`)에 저장한다. 정규장 분봉 테이블(`intraday_prices`)에는 넣지 않으므로
  발굴 지표는 정규장 분봉 그대로다. 그날 저장분이 없으면 토스에서 09:00 이전 1분봉을 한 번 받아 채운다
  (NXT 미거래 종목은 빈 결과로 그날 확정 → 대부분 ETF는 변화 없음). 그래서 지난 날짜에도 보인다.
- **애프터(15:40~20:00)**: 네이버 분봉, 라벨 '애프터(NXT)'. 장 마감 뒤에는 상세를 보는 종목만 분봉을 조용히 보충
  수집한다(종목당 60초 간격, 그날 NXT 미거래 종목 제외). 스케줄러 분봉 수집은 여전히 장중만.
- **목표가 알림**은 개장 전·애프터 체결가에도 반응한다(위 보충 수집 뒤에도 검사).
- **종목 상세**: 분봉 응답에 개장 전 분봉을 합치되 최대 2초만 기다리고 넘으면 캐시 값으로 응답한다. 차트는 두 구간을
  음영과 '개장 시작'·'애프터 시작' 세로선으로 구분하고, 가로 스크롤은 최신 구간(오른쪽 끝)부터 보여 준다.
  평일 08:00~20:00(KST)에는 분봉을 자주 갱신한다(`utils/realtime.js` `isIntradayRefreshWindow`).
- **대시보드 히트맵 미니그래프**: `/batch-intraday`는 개장 전 캐시만 즉시 붙이고(`peek_premarket_bars`, 지난 날짜는 DB
  저장분) 나머지는 백그라운드로 받는다(`warm_premarket`). 끝점은 셀 현재가와 같은 최신 체결가(`quote.last`)를 그 체결
  분에 붙이고(`mergeLiveSparkline`), 구간 경계에 라벨 없는 세로 점선을 긋는다(`sparkSessionMarks`).
- 거래 구간 경계(09:00:00 / 15:30:59)는 백엔드 `timeutil.trade_session`과 프론트 `utils/realtime.js` `tradeSession`이
  같아야 한다. 바꿀 때는 함께 바꾼다.

설치된 데스크톱 앱에는 `./build-dmg.sh`로 다시 빌드해야 위 변경이 반영된다.

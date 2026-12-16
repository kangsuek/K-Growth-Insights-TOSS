#!/usr/bin/env bash
# K-Growth Insights TOSS — macOS 데스크톱 앱(dmg)을 빌드합니다.
#
# 사용법:
#   ./build-dmg.sh                  # arm64 + x64 둘 다 (기본)
#   ./build-dmg.sh --arch arm64     # Apple Silicon만
#   ./build-dmg.sh --arch x64       # Intel만
#   ./build-dmg.sh --clean          # release/ 를 비우고 새로 빌드
#   ./build-dmg.sh --skip-tests     # 테스트 없이 빌드(빠름, 배포용으로는 비권장)
#   ./build-dmg.sh --skip-install   # npm install / uv sync 생략(이미 설치된 곳만. 없으면 설치)
set -euo pipefail
trap 'echo "" >&2; echo "✘ 빌드 실패 (build-dmg.sh:${LINENO})" >&2' ERR

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP="$ROOT/desktop"
RELEASE="$DESKTOP/release"
# desktop/main.js의 BACKEND_PORT와 반드시 같아야 한다. 프론트엔드 빌드가 이 값을
# import.meta.env.VITE_API_TARGET으로 번들에 굽는데(src/services/api.js), 여기서
# 안 맞으면 REST(/api, app:// 프록시 경유)는 되는데 실시간 시세 WebSocket만
# ws://localhost:8000으로 잘못 붙어 3초 주기 갱신이 조용히 멈춘다.
DESKTOP_BACKEND_PORT=18100

ARCH="both"
CLEAN=0
RUN_TESTS=1
DO_INSTALL=1

while [ $# -gt 0 ]; do
  case "$1" in
    --arch) ARCH="${2:-}"; shift 2 ;;
    --clean) CLEAN=1; shift ;;
    --skip-tests) RUN_TESTS=0; shift ;;
    --skip-install) DO_INSTALL=0; shift ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "알 수 없는 옵션: $1 (--help 참고)" >&2; exit 2 ;;
  esac
done

case "$ARCH" in
  arm64|x64|both) ;;
  *) echo "ERROR: --arch 는 arm64 | x64 | both 중 하나여야 합니다 (받은 값: $ARCH)" >&2; exit 2 ;;
esac

echo "=== K-Growth Insights TOSS dmg 빌드 ==="
echo "  프로젝트: $ROOT"
echo "  대상 아키텍처: $ARCH"
echo ""

# ── 0. 사전 확인 ──────────────────────────────────────────────────────────
[ "$(uname -s)" = "Darwin" ] || { echo "ERROR: dmg는 macOS에서만 만들 수 있습니다." >&2; exit 1; }
# uv 기본 설치 위치(~/.local/bin)가 PATH에 없는 셸에서도 찾을 수 있게 한다.
command -v uv >/dev/null 2>&1 || export PATH="$HOME/.local/bin:$PATH"
for cmd in uv node npm; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "ERROR: '$cmd' 가 없습니다. 설치 후 다시 실행하세요. (uv: brew install uv)" >&2; exit 1; }
done

# 서명 인증서 유무를 미리 알려준다. 없으면 electron-builder가 조용히 건너뛰므로,
# 다 만들고 나서야 서명이 안 된 걸 알게 되는 일을 막는다.
SIGN_ARGS=()
if security find-identity -v -p codesigning 2>/dev/null | grep -q "Developer ID Application"; then
  SIGNED="예"
else
  # 인증서가 없으면 ad-hoc 서명(identity "-")을 한다. 신원 증명은 안 되지만 번들 전체에 서명 봉인이
  # 생겨, 빌드 후 파일이 바뀌면 `codesign --verify`가 실패한다(asar 무결성 fuse와 함께 변조 탐지).
  SIGNED="ad-hoc(신원 없음)"
  SIGN_ARGS=(-c.mac.identity=-)
  echo "⚠ 'Developer ID Application' 인증서가 없어 ad-hoc 서명으로 빌드합니다."
  echo "  다른 Mac에서 열면 Gatekeeper가 막습니다(우클릭 → 열기로 우회)."
  echo "  배포용은 인증서를 넣고 'cd desktop && npm run build:release'(서명+공증)를 쓰세요."
  echo ""
fi

if [ "$CLEAN" -eq 1 ]; then
  echo "▶ release/ 정리"
  rm -rf "$RELEASE"
else
  # 이전 산출물이 남아 있으면 이번 빌드 결과와 섞여 보인다. 지우진 않고 알려만 준다.
  # (release/ 가 아직 없는 최초 빌드에서는 글롭이 매치되지 않는데, ls를 그대로 쓰면
  #  set -euo pipefail 아래에서 조용히 스크립트가 죽으므로 배열 글롭으로 안전하게 센다.)
  shopt -s nullglob
  existing_dmgs=("$RELEASE"/*.dmg)
  shopt -u nullglob
  old="${#existing_dmgs[@]}"
  if [ "$old" != "0" ]; then
    echo "▶ 기존 dmg ${old}개가 release/ 에 있습니다(같은 이름이면 덮어씁니다). --clean 으로 비울 수 있습니다."
  fi
fi

# ── 1. 의존성 ─────────────────────────────────────────────────────────────
# --skip-install이어도 설치 흔적이 아예 없는 곳은 설치한다(없으면 빌드가 곧바로 깨진다).
# --extra dev 없이 sync하면 pytest가 빠져 아래 테스트 단계가 깨진다.
# 패키징에는 tests/를 넣지 않으므로(electron-builder.yml filter) 앱 크기와는 무관하다.
if [ "$DO_INSTALL" -eq 1 ] || [ ! -d "$ROOT/backend/.venv" ]; then
  echo "▶ 백엔드 의존성 설치 (uv sync)"
  (cd "$ROOT/backend" && uv sync --extra dev)
fi
if [ "$DO_INSTALL" -eq 1 ] || [ ! -d "$ROOT/frontend/node_modules" ]; then
  echo "▶ 프론트엔드 의존성 설치 (npm install)"
  (cd "$ROOT/frontend" && npm install --silent)
fi
if [ "$DO_INSTALL" -eq 1 ] || [ ! -d "$DESKTOP/node_modules" ]; then
  echo "▶ 데스크톱(Electron) 의존성 설치 (npm install)"
  (cd "$DESKTOP" && npm install --silent)
fi

# ── 2. 테스트 ─────────────────────────────────────────────────────────────
if [ "$RUN_TESTS" -eq 1 ]; then
  echo "▶ 테스트 (--skip-tests 로 생략 가능)"
  (cd "$ROOT/backend" && uv run pytest -q)
  (cd "$ROOT/frontend" && npx vitest run --silent)
fi

# ── 2.5. 웹 앱 DB를 최초 실행 시드로 준비 ─────────────────────────────────
# desktop/seed/kgrowth.db가 있으면 첫 실행 시 electron이 그대로 사용자 DB로
# 복사한다(main.js setupBackendWorkspace, 기존 설치 데이터가 있으면 건드리지 않음).
# 웹 앱 DB(backend/data/kgrowth.db)가 없으면(최초 체크아웃 등) 조용히 건너뛴다 —
# electron-builder.yml의 seed 매핑은 디렉터리 기반이라 파일이 없어도 빌드가 깨지지 않는다.
echo "▶ 웹 앱 DB를 최초 실행 시드로 준비"
mkdir -p "$DESKTOP/seed"
rm -f "$DESKTOP/seed/kgrowth.db"
WEBAPP_DB="$ROOT/backend/data/kgrowth.db"
if [ -f "$WEBAPP_DB" ]; then
  cp "$WEBAPP_DB" "$DESKTOP/seed/kgrowth.db"
  echo "  ✔ $(du -h "$WEBAPP_DB" | cut -f1 | tr -d ' ') 시드 DB 준비 완료"
else
  echo "  ⚠ backend/data/kgrowth.db가 없어 시드 없이 빌드합니다(최초 실행 시 빈 DB로 시작)."
fi

# ── 3. 아이콘 + 프론트엔드 빌드 ───────────────────────────────────────────
# 프론트엔드 dist는 dmg에 그대로 실려 간다(electron-builder.yml extraResources).
# 소스만 고치고 빌드를 빼먹으면 옛 화면이 담긴 dmg가 나오므로 항상 새로 빌드한다.
echo "▶ 앱 아이콘 생성"
(cd "$DESKTOP" && npm run generate-icons --silent)

echo "▶ 프론트엔드 빌드 (데스크톱 백엔드 포트 ${DESKTOP_BACKEND_PORT}로 실시간 시세 WebSocket 연결)"
(cd "$ROOT/frontend" && VITE_API_TARGET="http://localhost:$DESKTOP_BACKEND_PORT" npm run build)

# ── 4. dmg 빌드 ───────────────────────────────────────────────────────────
# arm64·x64를 한 번에 돌리면 두 dmg가 같은 볼륨 이름으로 동시에 마운트돼
# hdiutil detach가 실패한다. 반드시 순차 실행한다(electron-builder.yml 주석 참고).
BUILT_APP_DIRS=()
build_one() {
  echo "▶ dmg 빌드 ($1)"
  if [ "$1" = "arm64" ]; then BUILT_APP_DIRS+=("$RELEASE/mac-arm64"); else BUILT_APP_DIRS+=("$RELEASE/mac"); fi
  (cd "$DESKTOP" && npm run "build:$1" -- ${SIGN_ARGS[@]+"${SIGN_ARGS[@]}"})
}
if [ "$ARCH" = "arm64" ] || [ "$ARCH" = "both" ]; then build_one arm64; fi
if [ "$ARCH" = "x64" ]   || [ "$ARCH" = "both" ]; then build_one x64; fi

# ── 5. 검증 ───────────────────────────────────────────────────────────────
echo ""
echo "▶ dmg 검증"
shopt -s nullglob
dmgs=("$RELEASE"/*.dmg)
if [ ${#dmgs[@]} -eq 0 ]; then
  echo "ERROR: dmg가 생성되지 않았습니다." >&2
  exit 1
fi
for dmg in "${dmgs[@]}"; do
  if hdiutil verify "$dmg" >/dev/null 2>&1; then
    echo "  ✔ $(basename "$dmg")  체크섬 정상"
  else
    echo "  ✘ $(basename "$dmg")  체크섬 실패" >&2
    exit 1
  fi
done

# 이번에 빌드한 앱 번들의 서명 봉인 검증(빌드 후 변조·누락 파일이 있으면 여기서 실패한다).
for app_dir in "${BUILT_APP_DIRS[@]}"; do
  for app in "$app_dir"/*.app; do
    if codesign --verify --deep --strict "$app" 2>/dev/null; then
      echo "  ✔ $(basename "$app_dir")/$(basename "$app")  서명 봉인 정상"
    else
      echo "  ✘ $app  서명 검증 실패" >&2
      exit 1
    fi
  done
done

# 받은 쪽이 파일이 바뀌지 않았는지 확인할 수 있게 SHA-256 체크섬을 남긴다
# (확인: cd desktop/release && shasum -a 256 -c SHA256SUMS.txt).
(cd "$RELEASE" && shasum -a 256 -- *.dmg > SHA256SUMS.txt)
echo "  ✔ SHA256SUMS.txt 생성"

echo ""
echo "=== 빌드 완료 ==="
echo "  코드 서명: $SIGNED"
echo "  출력 위치: $RELEASE"
for dmg in "${dmgs[@]}"; do
  printf '    %s  (%s)\n' "$(basename "$dmg")" "$(du -h "$dmg" | cut -f1 | tr -d ' ')"
done
echo ""
echo "  Apple Silicon → '-arm64.dmg',  Intel Mac → 접미사 없는 '.dmg'"
echo "  앱을 처음 실행하면 uv로 파이썬 환경을 만들므로 uv가 설치돼 있어야 합니다."

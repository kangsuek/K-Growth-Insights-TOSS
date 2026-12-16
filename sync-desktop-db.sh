#!/usr/bin/env bash
# K-Growth Insights TOSS — 설치된 데스크톱 앱 DB와 개발 환경 DB(backend/data/kgrowth.db)를 동기화합니다.
# 대상 DB는 항상 먼저 백업하고, 원본의 일관된 스냅샷이 무결성 검사를 통과했을 때만 교체합니다.
#
# 사용법:
#   ./sync-desktop-db.sh              # 데스크톱 앱 DB → 개발 환경 DB (기본, --from-app과 같음)
#   ./sync-desktop-db.sh --from-app   # 데스크톱 앱 DB → 개발 환경 DB
#   ./sync-desktop-db.sh --to-app     # 개발 환경 DB → 데스크톱 앱 DB (앱을 종료한 뒤 실행)
#
# 환경변수:
#   KGROWTH_APP_SUPPORT  데스크톱 앱 데이터 폴더
#                        (기본: ~/Library/Application Support/kgrowth-insights-toss-desktop)
set -euo pipefail
# 새로 만드는 DB·백업 파일(보유 종목·거래내역)은 소유자만 읽고 쓸 수 있게 만든다.
umask 077
trap 'echo "" >&2; echo "✘ 실패 (sync-desktop-db.sh:${LINENO})" >&2' ERR

usage() {
  sed -n '5,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

DIRECTION="from-app"
case "${1:-}" in
  ""|--from-app) DIRECTION="from-app" ;;
  --to-app)      DIRECTION="to-app" ;;
  -h|--help)     usage; exit 0 ;;
  *)             echo "ERROR: 알 수 없는 인자: $1" >&2; echo "" >&2; usage >&2; exit 1 ;;
esac
if [ "$#" -gt 1 ]; then echo "ERROR: 인자는 하나만 받습니다." >&2; usage >&2; exit 1; fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEV_DATA_DIR="$ROOT/backend/data"
DEV_DB="$DEV_DATA_DIR/kgrowth.db"
APP_SUPPORT="${KGROWTH_APP_SUPPORT:-$HOME/Library/Application Support/kgrowth-insights-toss-desktop}"
APP_DATA_DIR="$APP_SUPPORT/data"
APP_DB="$APP_DATA_DIR/kgrowth.db"
APP_BACKEND_PORT=18100

if [ "$DIRECTION" = "from-app" ]; then
  SRC_DB="$APP_DB";  SRC_LABEL="설치된 앱"
  DST_DB="$DEV_DB";  DST_LABEL="개발 환경"; DST_DIR="$DEV_DATA_DIR"
  echo "=== 데스크톱 앱 DB → 개발 환경 DB 동기화 ==="
else
  SRC_DB="$DEV_DB";  SRC_LABEL="개발 환경"
  DST_DB="$APP_DB";  DST_LABEL="설치된 앱"; DST_DIR="$APP_DATA_DIR"
  echo "=== 개발 환경 DB → 데스크톱 앱 DB 동기화 ==="
fi
echo "  원본($SRC_LABEL): $SRC_DB"
echo "  대상($DST_LABEL): $DST_DB"
echo ""

# ── 0. 사전 확인 ──────────────────────────────────────────────────────────
command -v sqlite3 >/dev/null 2>&1 || { echo "ERROR: sqlite3 명령이 없습니다." >&2; exit 1; }

app_running() {
  # 패키지 앱은 프로세스 이름으로, 개발 모드 Electron(같은 userData를 씀)은 백엔드 포트로 잡는다.
  pgrep -f "K-Growth Insights TOSS.app" >/dev/null 2>&1 \
    || lsof -nP -iTCP:"$APP_BACKEND_PORT" -sTCP:LISTEN >/dev/null 2>&1
}
dev_backend_running() {
  lsof -nP -iTCP:8000 -sTCP:LISTEN >/dev/null 2>&1
}

if [ "$DIRECTION" = "from-app" ]; then
  if [ ! -f "$APP_DB" ]; then
    echo "ERROR: 설치된 앱의 DB가 없습니다: $APP_DB" >&2
    echo "  앱을 한 번 이상 실행했는지 확인하세요." >&2
    exit 1
  fi
  # 원본(앱) 쪽은 snapshot()이 WAL 변경분까지 반영한 일관된 스냅샷을 뜨므로 실행 중이어도 안전하다.
  if app_running; then
    echo "ℹ 데스크톱 앱이 실행 중입니다 — 지금 시점의 스냅샷을 가져옵니다."
  fi
  # 대상(개발 DB)을 열고 있는 프로세스가 있으면 교체한 파일이 그 프로세스에 덮어써질 수 있다.
  if dev_backend_running; then
    echo "ERROR: 개발 백엔드(포트 8000)가 실행 중입니다. ./stop.sh 로 먼저 종료하세요." >&2
    exit 1
  fi
else
  if [ ! -f "$DEV_DB" ]; then
    echo "ERROR: 개발 환경 DB가 없습니다: $DEV_DB" >&2
    exit 1
  fi
  # 앱 데이터 폴더(.env·venv 등)는 앱이 처음 실행될 때 만든다. 폴더 자체가 없으면 설치·실행 전이다.
  if [ ! -d "$APP_SUPPORT" ]; then
    echo "ERROR: 데스크톱 앱 데이터 폴더가 없습니다: $APP_SUPPORT" >&2
    echo "  앱을 한 번 실행해 초기 설정을 끝낸 뒤 종료하고 다시 시도하세요." >&2
    exit 1
  fi
  # 앱이 DB를 열고 있는 동안 파일을 바꾸면 앱이 옛 파일·WAL에 계속 써서 데이터가 꼬인다.
  if app_running; then
    echo "ERROR: 데스크톱 앱이 실행 중입니다(또는 포트 $APP_BACKEND_PORT 사용 중). 앱을 완전히 종료한 뒤 다시 시도하세요." >&2
    exit 1
  fi
  if dev_backend_running; then
    echo "ℹ 개발 백엔드가 실행 중입니다 — 지금 시점의 스냅샷을 가져옵니다."
  fi
  mkdir -p "$APP_DATA_DIR"
fi

# $1 DB를 $2 단일 파일로 스냅샷한다(WAL 변경분 포함).
# - -wal 파일이 있으면 아직 본 파일에 반영 안 된 변경분이 있을 수 있으므로 sqlite3 .backup을 쓴다.
#   (-wal/-shm이 이미 있으니 원본 폴더에 새 파일이 생기지 않는다.)
# - -wal이 없으면 본 파일만으로 완전하므로 그대로 복사한다. (-readonly 열기는 -shm이 없는
#   WAL DB를 못 열고, 일반 열기는 macOS sqlite3가 빈 -wal/-shm을 원본 폴더에 남긴다.)
# 결과물은 DELETE 저널 모드로 바꿔 -wal/-shm 없이 파일 하나로 완결되게 한다
# (백엔드는 접속 시 다시 WAL로 전환한다).
snapshot() {
  rm -f "$2" "$2-wal" "$2-shm"
  if [ -f "$1-wal" ]; then
    sqlite3 "$1" ".backup '$2'"
  else
    cp "$1" "$2"
  fi
  sqlite3 "$2" "PRAGMA journal_mode=DELETE;" >/dev/null
  rm -f "$2-wal" "$2-shm"
}

# ── 1. 대상 DB 백업 ───────────────────────────────────────────────────────
mkdir -p "$DST_DIR/backup"
if [ -f "$DST_DB" ]; then
  TS="$(date +%Y%m%d_%H%M%S)"
  BACKUP="$DST_DIR/backup/kgrowth.db.bak_${TS}"
  snapshot "$DST_DB" "$BACKUP"
  echo "▶ 기존 $DST_LABEL DB 백업: $BACKUP"
fi

# ── 2. 원본을 대상 폴더의 임시 파일로 스냅샷 ──────────────────────────────
TMP_DB="$DST_DIR/kgrowth.db.sync_tmp"
trap 'rm -f "$TMP_DB" "$TMP_DB-wal" "$TMP_DB-shm"' EXIT
echo "▶ $SRC_LABEL DB 스냅샷 → 임시 파일"
snapshot "$SRC_DB" "$TMP_DB"

# ── 3. 무결성 검증 후 교체 ────────────────────────────────────────────────
echo "▶ 무결성 검사"
RESULT="$(sqlite3 "$TMP_DB" "PRAGMA integrity_check;")"
if [ "$RESULT" != "ok" ]; then
  echo "ERROR: 무결성 검사 실패 — $DST_LABEL DB는 바꾸지 않았습니다: $RESULT" >&2
  exit 1
fi
echo "  ✔ ok"

# 검증을 통과한 스냅샷만 대상 DB 자리로 옮긴다(같은 디렉터리라 mv는 원자적).
# 이전 DB의 -wal/-shm이 남아 있으면 새 DB에 잘못 적용되므로 함께 지운다.
rm -f "$DST_DB-wal" "$DST_DB-shm"
mv -f "$TMP_DB" "$DST_DB"

echo ""
echo "=== 완료 ==="
echo "  $(du -h "$DST_DB" | cut -f1 | tr -d ' ')  $DST_DB"
if [ "$DIRECTION" = "from-app" ]; then
  echo "  ./run.sh 로 개발 서버를 다시 시작하면 앱의 최신 데이터로 확인할 수 있습니다."
else
  echo "  데스크톱 앱을 다시 실행하면 개발 환경 데이터로 확인할 수 있습니다."
fi

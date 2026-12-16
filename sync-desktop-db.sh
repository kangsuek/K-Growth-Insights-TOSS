#!/usr/bin/env bash
# K-Growth Insights TOSS — 설치된 데스크톱 앱의 kgrowth.db를 개발 환경
# (backend/data/kgrowth.db)으로 가져옵니다. 반대 방향(개발 DB를 앱에 넣기)은
# 이 스크립트의 범위가 아니다 — 필요하면 직접 cp 하세요.
#
# 사용법:
#   ./sync-desktop-db.sh
set -euo pipefail
# 새로 만드는 DB·백업 파일(보유 종목·거래내역)은 소유자만 읽고 쓸 수 있게 만든다.
umask 077
trap 'echo "" >&2; echo "✘ 실패 (sync-desktop-db.sh:${LINENO})" >&2' ERR

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEV_DATA_DIR="$ROOT/backend/data"
DEV_DB="$DEV_DATA_DIR/kgrowth.db"
APP_SUPPORT="$HOME/Library/Application Support/kgrowth-insights-toss-desktop"
APP_DB="$APP_SUPPORT/data/kgrowth.db"

echo "=== 데스크톱 앱 DB → 개발 환경 DB 동기화 ==="
echo "  원본(설치된 앱): $APP_DB"
echo "  대상(개발 환경): $DEV_DB"
echo ""

# ── 0. 사전 확인 ──────────────────────────────────────────────────────────
command -v sqlite3 >/dev/null 2>&1 || { echo "ERROR: sqlite3 명령이 없습니다." >&2; exit 1; }

if [ ! -f "$APP_DB" ]; then
  echo "ERROR: 설치된 앱의 DB가 없습니다: $APP_DB" >&2
  echo "  앱을 한 번 이상 실행했는지 확인하세요." >&2
  exit 1
fi

# DB는 WAL 모드라 최근 변경분이 -wal 파일에만 있을 수 있다. 아래 snapshot()이 이를 반영한
# 일관된 스냅샷을 뜨므로 앱이 실행 중이어도 안전하다.
if pgrep -f "K-Growth Insights TOSS.app" >/dev/null 2>&1; then
  echo "ℹ 데스크톱 앱이 실행 중입니다 — 지금 시점의 스냅샷을 가져옵니다."
fi

if lsof -nP -iTCP:8000 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "ERROR: 개발 백엔드(포트 8000)가 실행 중입니다. ./stop.sh 로 먼저 종료하세요." >&2
  exit 1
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

# ── 1. 백업 ───────────────────────────────────────────────────────────────
mkdir -p "$DEV_DATA_DIR/backup"
if [ -f "$DEV_DB" ]; then
  TS="$(date +%Y%m%d_%H%M%S)"
  BACKUP="$DEV_DATA_DIR/backup/kgrowth.db.bak_${TS}"
  snapshot "$DEV_DB" "$BACKUP"
  echo "▶ 기존 개발 DB 백업: $BACKUP"
fi

# ── 2. 임시 파일로 복사 ───────────────────────────────────────────────────
TMP_DB="$DEV_DATA_DIR/kgrowth.db.sync_tmp"
trap 'rm -f "$TMP_DB" "$TMP_DB-wal" "$TMP_DB-shm"' EXIT
echo "▶ 앱 DB 스냅샷 → 임시 파일"
snapshot "$APP_DB" "$TMP_DB"

# ── 3. 무결성 검증 후 교체 ────────────────────────────────────────────────
echo "▶ 무결성 검사"
RESULT="$(sqlite3 "$TMP_DB" "PRAGMA integrity_check;")"
if [ "$RESULT" != "ok" ]; then
  echo "ERROR: 무결성 검사 실패 — 개발 DB는 바꾸지 않았습니다: $RESULT" >&2
  exit 1
fi
echo "  ✔ ok"

# 검증을 통과한 스냅샷만 개발 DB 자리로 옮긴다(같은 디렉터리라 mv는 원자적).
# 이전 DB의 -wal/-shm이 남아 있으면 새 DB에 잘못 적용되므로 함께 지운다.
rm -f "$DEV_DB-wal" "$DEV_DB-shm"
mv -f "$TMP_DB" "$DEV_DB"

echo ""
echo "=== 완료 ==="
echo "  $(du -h "$DEV_DB" | cut -f1 | tr -d ' ')  $DEV_DB"
echo "  ./run.sh 로 개발 서버를 다시 시작하면 앱의 최신 데이터로 확인할 수 있습니다."

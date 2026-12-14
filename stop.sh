#!/usr/bin/env bash
# K-Growth Insights TOSS — 백엔드/프론트엔드 프로세스를 종료합니다.
# 이 앱의 포트(8000/5173)에서 LISTEN 중인 서버 프로세스만 종료한다. 포트에 접속만 한
# 클라이언트(브라우저 등)는 건드리지 않는다. 단, V2 원본도 같은 포트를 쓰므로 V2를
# 이 포트로 띄워 두었다면 함께 종료된다(두 앱은 원래 동시에 실행할 수 없다).
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_DIR="$ROOT/.run"

BACKEND_PORT=8000
FRONTEND_PORT=5173

killed=0

# 해당 포트에서 LISTEN 중인 프로세스 PID를 공백으로 구분해 출력한다.
listen_pids() {
  lsof -ti tcp:"$1" -sTCP:LISTEN 2>/dev/null | tr '\n' ' ' | sed 's/ *$//'
}

for port in "$BACKEND_PORT" "$FRONTEND_PORT"; do
  pids="$(listen_pids "$port")"
  if [ -n "$pids" ]; then
    echo "▶ :$port 포트 프로세스 종료: $pids"
    kill $pids 2>/dev/null || true
    killed=1
  fi
done

pkill -f "uvicorn app.main:app.*--port $BACKEND_PORT" 2>/dev/null && killed=1 || true
pkill -f "vite.*--port $FRONTEND_PORT" 2>/dev/null && killed=1 || true

# run.sh가 곧바로 다시 띄울 수 있도록 포트가 실제로 빌 때까지 최대 5초 기다리고,
# 그래도 남아 있으면 강제 종료한다.
#   (lsof 호출 자체가 수백 ms 걸리므로 횟수가 아니라 경과 시간으로 제한한다.)
deadline=$((SECONDS + 5))
for port in "$BACKEND_PORT" "$FRONTEND_PORT"; do
  while [ -n "$(listen_pids "$port")" ] && [ "$SECONDS" -lt "$deadline" ]; do
    sleep 0.2
  done
  pids="$(listen_pids "$port")"
  if [ -n "$pids" ]; then
    echo "⚠ :$port 포트가 5초 안에 비지 않아 강제 종료: $pids"
    kill -9 $pids 2>/dev/null || true
  fi
done

rm -f "$RUN_DIR/backend.pid" "$RUN_DIR/frontend.pid" 2>/dev/null || true

if [ "$killed" -eq 1 ]; then
  echo "✔ 모든 백엔드/프론트엔드 프로세스를 종료했습니다."
else
  echo "실행 중인 백엔드/프론트엔드 프로세스가 없습니다."
fi

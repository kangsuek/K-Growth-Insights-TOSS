"""실시간 시세 WebSocket 릴레이 + 연결 상태·WS 티켓 REST 라우터."""
from __future__ import annotations

import json

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect

from app import config, security
from app.security import require_api_key
from app.services.realtime import realtime_manager

router = APIRouter()


@router.websocket("/ws/realtime")
async def realtime_ws(websocket: WebSocket, ticket: str | None = None) -> None:
    # 브라우저 네이티브 WebSocket은 커스텀 헤더를 못 붙이므로, 장기 비밀키 대신
    # 연결 직전 발급받은 1회용 티켓을 쿼리파라미터로 검사한다(app.security 참고).
    # WebSocket엔 CORS가 없어, 다른 사이트가 관심종목 시세 스트림에 붙지 못하게 Origin을 직접 본다.
    if not security.is_allowed_ws_origin(websocket.headers):
        await websocket.close(code=1008)
        return
    if config.API_KEY and not security.consume_ws_ticket(ticket):
        await websocket.close(code=1008)  # policy violation
        return
    await websocket.accept()
    realtime_manager.register(websocket)
    try:
        snapshot = realtime_manager.snapshot()
        if snapshot["quotes"]:
            await websocket.send_text(json.dumps({"type": "snapshot", "data": snapshot}))
        while True:
            # 클라이언트가 보내는 메시지는 쓰지 않지만, disconnect를 감지하려면 계속 대기해야 한다.
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        realtime_manager.unregister(websocket)


@router.post("/api/realtime/ws-ticket", dependencies=[Depends(require_api_key)])
async def issue_ws_ticket() -> dict:
    """WS 연결용 1회용 단기 토큰 발급(연결 직전 호출). API_KEY 미설정이면 이 엔드포인트도
    인증 없이 열려 있지만, 그 상태에선 프론트가 애초에 이 엔드포인트를 호출하지 않는다."""
    return security.issue_ws_ticket()


@router.get("/api/realtime/status", dependencies=[Depends(require_api_key)])
async def get_status() -> dict:
    """실시간 연결 상태(헤더 상태 배지용). 토스 키 없음·인증 실패·연결 끊김을 화면에 알린다."""
    return realtime_manager.get_status()

"""공유 API 키 인증(선택, API_KEY 미설정 시 완전 비활성)."""
from __future__ import annotations

import secrets
import threading
import time

from fastapi import HTTPException, Request, Security
from fastapi.security import APIKeyHeader
from starlette.responses import PlainTextResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app import config

_api_key_header = APIKeyHeader(name="X-API-Key", auto_error=False)

_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}


def _hostname(host_header: str) -> str:
    """Host 헤더 값에서 포트를 떼고 소문자 호스트명만 남긴다('[::1]:8000' → '::1')."""
    host = host_header.strip().lower()
    if host.startswith("["):  # IPv6 리터럴
        return host[1:host.find("]")] if "]" in host else host[1:]
    return host.rsplit(":", 1)[0] if host.count(":") == 1 else host


# --- Host 헤더 검증(DNS 리바인딩 방어) -------------------------------------------


class HostGuardMiddleware:
    """허용 목록(config.ALLOWED_HOSTS)에 없는 Host로 온 http/websocket 요청을 거부한다.

    백엔드는 127.0.0.1에만 바인딩하지만, 악성 웹페이지가 DNS 리바인딩으로 자기 도메인을
    127.0.0.1로 바꾸면 브라우저가 그 페이지와 같은 출처로 백엔드 응답을 읽을 수 있다. 이때도
    Host 헤더는 공격자 도메인으로 남으므로 여기서 막힌다. 목록은 요청 시점에 읽어
    테스트·런타임에서 바꿀 수 있게 한다('*'이면 검사하지 않음).
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket") or "*" in config.ALLOWED_HOSTS:
            await self.app(scope, receive, send)
            return
        host = ""
        for name, value in scope.get("headers") or []:
            if name == b"host":
                host = value.decode("latin-1")
                break
        if _hostname(host) in config.ALLOWED_HOSTS:
            await self.app(scope, receive, send)
            return
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        await PlainTextResponse("Invalid host header", status_code=400)(scope, receive, send)


# --- CSRF 방어 ------------------------------------------------------------------

_UNSAFE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


class CsrfGuardMiddleware:
    """/api의 상태 변경 요청(POST·PUT·PATCH·DELETE)에 X-Requested-With 헤더를 요구한다.

    본문 없는 POST(예: /api/data/collect-all)는 다른 사이트가 form·fetch 단순 요청으로 보내도
    프리플라이트 없이 실행된다. 커스텀 헤더를 붙이면 브라우저가 반드시 CORS 프리플라이트를
    거치고, 허용 출처(CORS_ORIGINS) 밖에서는 막힌다. 우리 프론트(axios)는 항상 이 헤더를 보낸다.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or not config.CSRF_HEADER_REQUIRED
            or scope.get("method") not in _UNSAFE_METHODS
            or not scope.get("path", "").startswith("/api/")
        ):
            await self.app(scope, receive, send)
            return
        if any(name == b"x-requested-with" for name, _ in scope.get("headers") or []):
            await self.app(scope, receive, send)
            return
        await PlainTextResponse("Missing X-Requested-With header", status_code=403)(scope, receive, send)


def _origin_hostport(origin: str) -> str:
    """'https://mymac.ts.net' → 'mymac.ts.net', 'http://localhost:5173' → 'localhost:5173'."""
    return origin.split("://", 1)[-1].rstrip("/").lower()


def is_allowed_ws_origin(headers) -> bool:
    """실시간 WS 연결의 Origin을 검사한다(다른 사이트가 시세 스트림을 엿보지 못하게).

    WebSocket에는 CORS가 적용되지 않아 직접 확인해야 한다. Origin이 없으면(브라우저가 아닌
    클라이언트) 허용하고, CORS_ORIGINS(데스크톱 app://localhost 포함)에 있거나 Origin 호스트가
    접속한 Host(Vite 프록시를 거쳤으면 X-Forwarded-Host)와 같으면 허용한다.
    """
    origin = headers.get("origin")
    if not origin:
        return True
    if origin.rstrip("/") in {o.strip().rstrip("/") for o in config.CORS_ORIGINS}:
        return True
    target = headers.get("x-forwarded-host") or headers.get("host") or ""
    return _origin_hostport(origin) == target.strip().lower()


def is_local_request(request: Request) -> bool:
    """이 앱을 실행 중인 맥에서 직접 연 화면의 요청인지 판정한다(원본 API 키 조회 허용 기준).

    휴대폰은 Tailscale serve → Vite 프록시를 거쳐 들어와 백엔드에서 보면 클라이언트가 항상
    127.0.0.1이라, 접속 주소만으로는 구분이 안 된다. 그래서 Vite가 원래 브라우저의 Host를
    X-Forwarded-Host로 덮어써 넘기게 하고(vite.config.js), 그 값이 로컬 호스트일 때만 허용한다.
    Tailscale serve가 붙이는 신원 헤더가 있으면 이중으로 거부한다.
    """
    if request.client is None or request.client.host not in _LOOPBACK_HOSTS:
        return False
    if request.headers.get("tailscale-user-login"):
        return False
    forwarded_host = request.headers.get("x-forwarded-host")
    if forwarded_host is not None and _hostname(forwarded_host) not in _LOOPBACK_HOSTS:
        return False
    return True


def require_api_key(key: str | None = Security(_api_key_header)) -> None:
    if not config.API_KEY:
        return
    # 응답 시간 차이로 키를 한 글자씩 추측하지 못하도록 상수 시간으로 비교한다.
    if key is None or not secrets.compare_digest(key.encode(), config.API_KEY.encode()):
        raise HTTPException(status_code=401, detail="유효하지 않은 API 키입니다")


# --- WebSocket 1회용 접속 티켓 -------------------------------------------------
#
# 브라우저 네이티브 WebSocket은 커스텀 헤더를 못 붙여 쿼리파라미터로 인증해야 하는데,
# 장기 비밀키(API_KEY)를 그대로 쓰면 리버스 프록시 접근 로그·브라우저 히스토리에
# 평문으로 남는다. 그래서 연결 직전 이 짧은 TTL의 1회용 토큰을 발급받아 그것만 쿼리에
# 싣는다 — 개인용 단일 프로세스 앱이라 DB/Redis 없이 인메모리로 충분하다.

WS_TICKET_TTL_SECONDS = 30
_tickets: dict[str, float] = {}
_tickets_lock = threading.Lock()


def issue_ws_ticket() -> dict:
    """1회용 WS 접속 티켓 발급. 짧은 TTL 후 자동 만료, 사용 시 즉시 소모."""
    token = secrets.token_urlsafe(32)
    expires_at = time.monotonic() + WS_TICKET_TTL_SECONDS
    with _tickets_lock:
        now = time.monotonic()
        for expired in [t for t, exp in _tickets.items() if exp < now]:
            del _tickets[expired]
        _tickets[token] = expires_at
    return {"ticket": token, "expires_in": WS_TICKET_TTL_SECONDS}


def consume_ws_ticket(token: str | None) -> bool:
    """티켓을 검증하고 즉시 제거(1회용)한다. 유효했으면 True."""
    if not token:
        return False
    with _tickets_lock:
        expires_at = _tickets.pop(token, None)
    return expires_at is not None and expires_at >= time.monotonic()

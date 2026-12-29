from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable
from typing import Any

from opentelemetry import context, propagate, trace
from opentelemetry.trace import SpanKind, Status, StatusCode

from ._setup import capture_error, tracer


def _begin(method: str, path: str, carrier: dict[str, str]) -> trace.Span:
    return tracer().start_span(method, context=propagate.extract(carrier), kind=SpanKind.SERVER, attributes={"http.request.method": method, "url.path": path})


def _end(s: trace.Span, method: str, route: str | None, status: int) -> None:
    if route:
        s.update_name(f"{method} {route}")
        s.set_attribute("http.route", route)
    s.set_attribute("http.response.status_code", status)
    if status >= 500:
        s.set_attribute("error.type", str(status))
        if getattr(getattr(s, "status", None), "status_code", None) is not StatusCode.ERROR:
            s.set_status(Status(StatusCode.ERROR))
    s.end()


class _Body:
    """Ends the span when the response body is finished, not when it starts."""

    def __init__(self, body: Iterable[bytes], s: trace.Span, done: Callable[[], None]):
        self.body, self.span, self.done = body, s, done

    def __iter__(self):
        with trace.use_span(self.span, record_exception=False, set_status_on_exception=False):
            try:
                yield from self.body
            except Exception as e:
                capture_error(e)
                raise

    def close(self) -> None:  # the server calls this in every case
        try:
            if hasattr(self.body, "close"):
                self.body.close()
        finally:
            self.done()


def wsgi(app: Callable[..., Iterable[bytes]], route: Callable[[dict[str, Any]], str | None] | None = None) -> Callable[..., Iterable[bytes]]:
    """Trace a WSGI application such as Flask or Django.

    ``route`` maps the environ to the matched pattern. Without it, Flask's
    pattern is used when present, and TraceFlow masks IDs in the path otherwise.
    """

    def pattern(environ: dict[str, Any]) -> str | None:
        if route:
            return route(environ)
        rule = getattr(environ.get("werkzeug.request"), "url_rule", None)
        return str(rule) if rule else None

    def wrapped(environ: dict[str, Any], start_response: Callable[..., Any]) -> Iterable[bytes]:
        method = environ.get("REQUEST_METHOD", "GET")
        carrier = {k[5:].replace("_", "-").lower(): v for k, v in environ.items() if k.startswith("HTTP_")}
        s = _begin(method, environ.get("PATH_INFO") or "/", carrier)
        status = 200

        def start(line: str, headers: list[tuple[str, str]], exc_info: Any = None) -> Any:
            nonlocal status
            status = int(line.split(" ", 1)[0])
            return start_response(line, headers, exc_info) if exc_info else start_response(line, headers)

        try:
            with trace.use_span(s, record_exception=False, set_status_on_exception=False):
                try:
                    body = app(environ, start)
                except Exception as e:
                    capture_error(e)
                    raise
        except BaseException:
            _end(s, method, pattern(environ), 500)
            raise
        return _Body(body, s, lambda: _end(s, method, pattern(environ), status))

    return wrapped


Scope = dict[str, Any]


def asgi(app: Callable[..., Awaitable[None]], route: Callable[[Scope], str | None] | None = None) -> Callable[..., Awaitable[None]]:
    """Trace an ASGI application such as FastAPI or Starlette."""

    def pattern(scope: Scope) -> str | None:
        return route(scope) if route else getattr(scope.get("route"), "path", None)

    async def wrapped(scope: Scope, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            return await app(scope, receive, send)
        method = scope["method"]
        s = _begin(method, scope["path"], {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope["headers"]})
        status = 500

        async def sender(message: dict[str, Any]) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        token = context.attach(trace.set_span_in_context(s))
        try:
            await app(scope, receive, sender)
        except Exception as e:
            capture_error(e)
            status = 500
            raise
        finally:
            context.detach(token)
            _end(s, method, pattern(scope), status)

    return wrapped

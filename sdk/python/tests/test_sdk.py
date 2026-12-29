import asyncio
import logging
import sqlite3

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, StatusCode

import traceflow

memory = InMemorySpanExporter()


@pytest.fixture(scope="session", autouse=True)
def provider():
    tp = TracerProvider()
    tp.add_span_processor(SimpleSpanProcessor(memory))
    trace.set_tracer_provider(tp)


@pytest.fixture
def spans():
    memory.clear()
    return lambda: {s.name: s for s in memory.get_finished_spans()}


PARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"


def call_wsgi(app, path="/orders/7"):
    seen = []
    body = app({"REQUEST_METHOD": "GET", "PATH_INFO": path, "HTTP_TRACEPARENT": PARENT}, lambda s, h, e=None: seen.append(s))
    try:
        return seen, b"".join(body)
    finally:
        body.close()


def test_wsgi_continues_the_trace_and_waits_for_the_body(spans):
    def app(environ, start_response):
        start_response("200 OK", [])

        def body():
            with traceflow.span("stream"):
                yield b"a"

        return body()

    seen, body = call_wsgi(traceflow.wsgi(app, route=lambda e: "/orders/{id}"))
    assert (seen, body) == (["200 OK"], b"a")
    s = spans()
    server = s["GET /orders/{id}"]
    assert server.kind is SpanKind.SERVER
    assert format(server.context.trace_id, "032x") == PARENT[3:35]
    assert format(server.parent.span_id, "016x") == PARENT[36:52]
    assert server.attributes["http.response.status_code"] == 200
    assert s["stream"].parent.span_id == server.context.span_id
    assert s["stream"].end_time <= server.end_time


def test_wsgi_records_one_exception_with_a_stack(spans):
    def app(environ, start_response):
        with traceflow.span("inner"):
            raise ValueError("boom")

    with pytest.raises(ValueError):
        call_wsgi(traceflow.wsgi(app))
    s = spans()
    for name in ("inner", "GET"):
        assert s[name].status.status_code is StatusCode.ERROR
        assert [e.name for e in s[name].events] == ["exception"]
    e = s["inner"].events[0].attributes
    assert e["exception.type"] == "ValueError" and "in app" in e["exception.stacktrace"]
    assert s["GET"].attributes["http.response.status_code"] == 500


def test_asgi(spans):
    class Route:
        path = "/users/{id}"

    async def app(scope, receive, send):
        scope["route"] = Route()
        with traceflow.span("work"):
            await asyncio.sleep(0)
        await send({"type": "http.response.start", "status": 503, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    sent = []

    async def send(m):
        sent.append(m["type"])

    asyncio.run(traceflow.asgi(app)({"type": "http", "method": "GET", "path": "/users/3", "headers": [(b"traceparent", PARENT.encode())]}, None, send))
    s = spans()
    server = s["GET /users/{id}"]
    assert sent == ["http.response.start", "http.response.body"]
    assert server.status.status_code is StatusCode.ERROR and server.attributes["error.type"] == "503"
    assert s["work"].parent.span_id == server.context.span_id
    assert format(server.context.trace_id, "032x") == PARENT[3:35]


def test_database(spans):
    db = traceflow.instrument_db(sqlite3.connect(":memory:"), "sqlite", "shop")
    db.execute("CREATE TABLE t (id INT)")
    with db:
        db.executemany("INSERT INTO t VALUES (?)", [(1,), (2,)])
    cur = db.cursor()
    assert cur.execute("SELECT id FROM t WHERE id > ?", (0,)).fetchall() == [(1,), (2,)]
    assert [r[0] for r in db.execute("SELECT id FROM t")] == [1, 2]
    assert cur.rowcount == -1 and db.total_changes == 2
    with pytest.raises(sqlite3.OperationalError):
        db.execute("SELECT * FROM missing WHERE secret = ?", ("hunter2",))
    got = memory.get_finished_spans()
    assert [s.name for s in got] == ["CREATE", "INSERT", "SELECT", "SELECT", "SELECT"]
    assert all(s.kind is SpanKind.CLIENT and s.attributes["db.system.name"] == "sqlite" and s.attributes["db.namespace"] == "shop" for s in got)
    assert got[-1].status.status_code is StatusCode.ERROR
    assert "hunter2" not in got[-1].to_json(), "parameters must never be recorded"


def test_client_span_propagates_and_hides_credentials(spans):
    headers = {}
    with traceflow.client_span("GET", "http://bob:pw@pay.internal:81/v1/charge?token=abc", headers) as s:
        assert format(s.get_span_context().trace_id, "032x") in headers["traceparent"]
    got = spans()["GET /v1/charge"]
    assert got.attributes["url.full"] == "http://pay.internal:81/v1/charge"
    assert got.attributes["server.address"] == "pay.internal" and got.attributes["server.port"] == 81


def test_unreachable_server_does_not_disturb_logging():
    # Port 9 is closed. Only the handler is created, no global provider.
    from opentelemetry.sdk.logs import LoggerProvider

    from traceflow._setup import _LogHandler

    log = logging.getLogger("quiet")
    h = _LogHandler(LoggerProvider(), logging.INFO)
    log.addHandler(h)
    try:
        raise KeyError("x")
    except KeyError:
        log.exception("failed", extra={"odd": object()})
    finally:
        log.removeHandler(h)

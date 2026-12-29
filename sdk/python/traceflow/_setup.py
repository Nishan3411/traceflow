from __future__ import annotations

import atexit
import contextlib
import logging
import os
import threading
import time
import traceback
from collections.abc import Iterator, Mapping, MutableMapping
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import psutil
from opentelemetry import metrics, propagate, trace
from opentelemetry.exporter.otlp.proto.http.log_exporter import OTLPLogExporter
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.logs import SeverityNumber, set_logger_provider
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.resources import OTELResourceDetector, Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.trace import SpanKind, Status, StatusCode

SCOPE = "traceflow"
_running: _Running | None = None


def tracer() -> trace.Tracer:
    return trace.get_tracer(SCOPE)


class _Running:
    """The providers in use, and a waiting thread for each to shut it down.

    The threads exist from the beginning because Python starts no new ones
    while it exits, and a flush to an unreachable server retries for long.
    """

    def __init__(self, handler: logging.Handler, providers: list[Any]):
        self.handler = handler
        self.stopping = threading.Event()
        self.done = [threading.Event() for _ in providers]
        for p, done in zip(providers, self.done, strict=True):
            threading.Thread(target=self._wait, args=(p, done), daemon=True, name="traceflow-stop").start()

    def _wait(self, provider: Any, done: threading.Event) -> None:
        self.stopping.wait()
        try:
            provider.shutdown()
        finally:
            done.set()


_BUILTIN = frozenset(vars(logging.makeLogRecord({}))) | {"message", "asctime", "taskName"}


class _LogHandler(logging.Handler):
    """Sends records of the standard logging module, with the active trace."""

    def __init__(self, provider: LoggerProvider, level: int):
        super().__init__(level)
        self._provider = provider

    def emit(self, r: logging.LogRecord) -> None:
        # The exporters log their own failures; exporting those would feed back.
        if r.name.startswith(("opentelemetry", "urllib3")):
            return
        try:
            number = SeverityNumber(next((n for limit, n in ((50, 21), (40, 17), (30, 13), (20, 9)) if r.levelno >= limit), 5))
            attrs = {k: v if isinstance(v, (str, bool, int, float)) else repr(v) for k, v in vars(r).items() if k not in _BUILTIN and v is not None}
            if r.exc_info and r.exc_info[1]:
                attrs["exception.type"] = type(r.exc_info[1]).__name__
                attrs["exception.message"] = str(r.exc_info[1])
                attrs["exception.stacktrace"] = "".join(traceback.format_exception(r.exc_info[1]))
            self._provider.get_logger(r.name).emit(timestamp=int(r.created * 1e9), severity_number=number, severity_text=r.levelname, body=r.getMessage(), attributes=attrs)
        except Exception:  # logging must never break the application
            self.handleError(r)


def start(
    service: str,
    *,
    endpoint: str | None = None,
    key: str | None = None,
    version: str | None = None,
    attributes: Mapping[str, str] | None = None,
    flush_seconds: float = 1.0,
    metric_seconds: float = 5.0,
    log_level: int = logging.INFO,
) -> None:
    """Configure the global OpenTelemetry providers and flush them at exit.

    Without ``endpoint`` and ``key`` the standard ``OTEL_EXPORTER_OTLP_*``
    variables apply. Records of the standard ``logging`` module are exported
    too, with the active trace attached. An unreachable server never blocks or
    fails the application.
    """
    global _running
    if _running:
        raise RuntimeError("traceflow.start was already called")
    attrs: dict[str, Any] = {"service.name": service, "host.name": os.uname().nodename, "process.pid": os.getpid(), **(attributes or {})}
    if version:
        attrs["service.version"] = version
    # The environment comes last, so OTEL_RESOURCE_ATTRIBUTES can override.
    resource = Resource.create(attrs).merge(OTELResourceDetector().detect())
    if not os.environ.get("OTEL_SERVICE_NAME") and "service.name" not in os.environ.get("OTEL_RESOURCE_ATTRIBUTES", ""):
        resource = resource.merge(Resource({"service.name": service}))

    def exporter(cls: Any, signal: str) -> Any:
        kw: dict[str, Any] = {}
        if endpoint:
            kw["endpoint"] = f"{endpoint.rstrip('/')}/v1/{signal}"
        if key:
            kw["headers"] = {"authorization": f"Bearer {key}"}
        return cls(**kw)

    tp = TracerProvider(resource=resource)
    tp.add_span_processor(BatchSpanProcessor(exporter(OTLPSpanExporter, "traces"), schedule_delay_millis=flush_seconds * 1000))
    mp = MeterProvider(resource=resource, metric_readers=[PeriodicExportingMetricReader(exporter(OTLPMetricExporter, "metrics"), export_interval_millis=metric_seconds * 1000)])
    lp = LoggerProvider(resource=resource)
    lp.add_log_record_processor(BatchLogRecordProcessor(exporter(OTLPLogExporter, "logs"), schedule_delay_millis=flush_seconds * 1000))
    trace.set_tracer_provider(tp)
    metrics.set_meter_provider(mp)
    set_logger_provider(lp)
    handler = _LogHandler(lp, log_level)
    root = logging.getLogger()
    root.addHandler(handler)
    if root.getEffectiveLevel() > log_level:
        root.setLevel(log_level)
    _process_metrics(mp.get_meter(SCOPE))
    _running = _Running(handler, [tp, mp, lp])
    atexit.register(stop)


def stop(timeout: float = 5.0) -> bool:
    """Flush what is buffered and report whether that finished in time.

    Runs by itself at a normal exit. It gives up after ``timeout`` seconds, so
    an unreachable server cannot keep the application from stopping.
    """
    global _running
    if not _running:
        return True
    r, _running = _running, None
    atexit.unregister(stop)
    logging.getLogger().removeHandler(r.handler)
    r.stopping.set()
    end = time.monotonic() + timeout
    return all([d.wait(max(0.0, end - time.monotonic())) for d in r.done])


def _process_metrics(meter: metrics.Meter) -> None:
    proc = psutil.Process()
    proc.cpu_percent()  # the first call sets the reference point
    cores = psutil.cpu_count() or 1
    meter.create_observable_gauge("process.cpu.utilization", [lambda _: [metrics.Observation(proc.cpu_percent() / 100 / cores)]], unit="1", description="Share of all cores used by this process")
    meter.create_observable_gauge("process.memory.usage", [lambda _: [metrics.Observation(proc.memory_info().rss)]], unit="By", description="Resident memory")


def logger(name: str = "app") -> logging.Logger:
    return logging.getLogger(name)


@contextlib.contextmanager
def span(name: str, kind: SpanKind = SpanKind.INTERNAL, **attributes: Any) -> Iterator[trace.Span]:
    """Time a piece of work. An exception is recorded and raised again."""
    with tracer().start_as_current_span(name, kind=kind, attributes=attributes, record_exception=False, set_status_on_exception=False) as s:
        try:
            yield s
        except Exception as e:
            capture_error(e)
            raise


@contextlib.contextmanager
def client_span(method: str, url: str, headers: MutableMapping[str, str]) -> Iterator[trace.Span]:
    """Trace an outgoing HTTP call and add the trace context to ``headers``."""
    u = urlsplit(url)
    host = u.hostname or ""
    clean = urlunsplit((u.scheme, f"{host}:{u.port}" if u.port else host, u.path, "", ""))  # no query, no credentials
    attrs: dict[str, Any] = {"http.request.method": method, "url.full": clean, "server.address": host}
    if u.port:
        attrs["server.port"] = u.port
    with span(f"{method} {u.path or '/'}", SpanKind.CLIENT, **attrs) as s:
        propagate.inject(headers)
        yield s


def capture_error(error: BaseException) -> None:
    """Record an exception with its stack on the current span and mark it failed."""
    s = trace.get_current_span()
    if getattr(error, "_traceflow_span", None) != s.get_span_context().span_id:  # once per span
        kind = type(error)
        name = kind.__qualname__ if kind.__module__ == "builtins" else f"{kind.__module__}.{kind.__qualname__}"
        s.add_event("exception", {
            "exception.type": name,
            "exception.message": str(error),
            "exception.stacktrace": "".join(traceback.format_exception(error)),
        })
        with contextlib.suppress(AttributeError):  # some exceptions have slots
            error._traceflow_span = s.get_span_context().span_id  # type: ignore[attr-defined]
    s.set_status(Status(StatusCode.ERROR, str(error)))

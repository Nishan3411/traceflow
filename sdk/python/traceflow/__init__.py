"""A thin layer over the OpenTelemetry Python SDK.

One call sets up traces, metrics and logs::

    import traceflow
    traceflow.start("billing")

The rest covers what nearly every service needs: ``wsgi`` and ``asgi``
middleware, ``instrument_db`` for any DB-API connection, ``client_span`` for
outgoing calls and ``capture_error``. Everything it emits is standard OTLP, so
another backend only needs a different ``OTEL_EXPORTER_OTLP_ENDPOINT``.
"""

from ._db import instrument_db
from ._setup import capture_error, client_span, logger, span, start, stop
from ._web import asgi, wsgi

__all__ = ["asgi", "capture_error", "client_span", "instrument_db", "logger", "span", "start", "stop", "wsgi"]

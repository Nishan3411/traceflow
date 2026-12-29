from __future__ import annotations

from typing import Any

from opentelemetry.trace import SpanKind

from ._setup import span


class _Proxy:
    def __init__(self, target: Any, attrs: dict[str, str]):
        object.__setattr__(self, "_target", target)
        object.__setattr__(self, "_attrs", attrs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._target, name)

    def __setattr__(self, name: str, value: Any) -> None:
        setattr(self._target, name, value)

    def __iter__(self) -> Any:
        return iter(self._target)

    def _run(self, method: str, sql: str, *args: Any) -> Any:
        # Only the statement is recorded, never the parameters. TraceFlow
        # removes literals from the statement when it arrives.
        with span(sql.split(None, 1)[0].upper() if sql.strip() else "query", SpanKind.CLIENT, **self._attrs, **{"db.query.text": sql}):
            return getattr(self._target, method)(sql, *args)


class _Cursor(_Proxy):
    def execute(self, sql: str, *args: Any) -> Any:
        r = self._run("execute", sql, *args)
        return self if r is self._target else r

    def executemany(self, sql: str, *args: Any) -> Any:
        r = self._run("executemany", sql, *args)
        return self if r is self._target else r

    def __enter__(self) -> _Cursor:
        self._target.__enter__()
        return self

    def __exit__(self, *exc: Any) -> Any:
        return self._target.__exit__(*exc)


class _Connection(_Proxy):
    def cursor(self, *args: Any, **kw: Any) -> _Cursor:
        return _Cursor(self._target.cursor(*args, **kw), self._attrs)

    # sqlite3 and psycopg offer these shortcuts on the connection itself.
    def execute(self, sql: str, *args: Any) -> Any:
        return _Cursor(self._run("execute", sql, *args), self._attrs)

    def executemany(self, sql: str, *args: Any) -> Any:
        return _Cursor(self._run("executemany", sql, *args), self._attrs)

    def __enter__(self) -> _Connection:
        self._target.__enter__()
        return self

    def __exit__(self, *exc: Any) -> Any:
        return self._target.__exit__(*exc)


def instrument_db(connection: Any, system: str, name: str = "") -> Any:
    """Wrap a DB-API connection so that every query becomes a span.

    ``system`` is the OpenTelemetry name of the database, such as
    ``postgresql``, ``mysql`` or ``sqlite``.
    """
    attrs = {"db.system.name": system}
    if name:
        attrs["db.namespace"] = name
    return _Connection(connection, attrs)

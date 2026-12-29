"""A small service in its own process, instrumented the way a user would."""

import socketserver
import sqlite3
import sys
from wsgiref.simple_server import WSGIRequestHandler, WSGIServer, make_server

import traceflow

traceflow.start("billing", version="2.0.0", attributes={"host.name": "python-host"}, metric_seconds=0.5)
db = traceflow.instrument_db(sqlite3.connect(":memory:"), "sqlite", "invoices")
db.execute("CREATE TABLE invoices (id INTEGER PRIMARY KEY, total INT)")
db.executemany("INSERT INTO invoices VALUES (?, ?)", [(i, i * 10) for i in range(1, 50)])


def app(environ, start_response):
    n = environ["PATH_INFO"].rsplit("/", 1)[1]
    cur = db.cursor()
    total = cur.execute(f"SELECT total FROM invoices WHERE id = {int(n)}").fetchone()
    traceflow.logger().info("invoice read", extra={"invoice": int(n)})
    if total is None:
        raise LookupError(f"invoice {n} does not exist")
    with traceflow.span("render"):
        body = str(total[0]).encode()
    start_response("200 OK", [("Content-Type", "text/plain")])
    return [body]


class Quiet(WSGIRequestHandler):
    def log_message(self, *args):
        pass


class Server(WSGIServer):
    def server_bind(self):  # without the reverse DNS lookup of the original
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address
        self.setup_environ()


with make_server("127.0.0.1", int(sys.argv[1]), traceflow.wsgi(app, route=lambda e: "/invoices/{id}"), server_class=Server, handler_class=Quiet) as server:
    print("ready", flush=True)
    for _ in range(int(sys.argv[2])):
        server.handle_request()
# No explicit stop: a normal exit has to flush by itself.

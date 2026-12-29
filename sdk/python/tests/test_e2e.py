"""A real Python service process exports to a real TraceFlow process."""

import json
import os
import pathlib
import subprocess
import sys
import time
import urllib.error
import urllib.request

import pytest

ROOT = pathlib.Path(__file__).parents[3]
BIN = ROOT / "bin" / "traceflow"
SERVER, SERVICE = 7435, 7436
KEY, PASSWORD = "tf_ingest_python_test_key_0123", "a password for tests"


def wait(what, f, seconds=15):
    end = time.monotonic() + seconds
    while True:
        try:
            if v := f():
                return v
        except (urllib.error.URLError, ConnectionError):
            pass
        assert time.monotonic() < end, f"timed out waiting for {what}"
        time.sleep(0.1)


@pytest.fixture
def api(tmp_path):
    if not BIN.exists():
        pytest.fail("bin/traceflow is missing, run: make bin/traceflow")
    base = f"http://127.0.0.1:{SERVER}"
    proc = subprocess.Popen([BIN], env={"TRACEFLOW_ADDR": f"127.0.0.1:{SERVER}", "TRACEFLOW_GRPC_ADDR": "off", "TRACEFLOW_DATA_DIR": str(tmp_path), "TRACEFLOW_ADMIN_PASSWORD": PASSWORD, "TRACEFLOW_INGEST_KEY": KEY}, stderr=subprocess.DEVNULL)
    try:
        wait("the server", lambda: urllib.request.urlopen(base + "/healthz").status == 200)
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())
        opener.open(base + "/api/v1/login", json.dumps({"user": "admin", "password": PASSWORD}).encode())
        yield lambda path: json.load(opener.open(f"{base}/api/v1/{path}"))
    finally:
        proc.terminate()
        assert proc.wait(20) == 0


def test_python_service_end_to_end(api):
    env = {**os.environ, "OTEL_EXPORTER_OTLP_ENDPOINT": f"http://127.0.0.1:{SERVER}", "OTEL_EXPORTER_OTLP_HEADERS": f"authorization=Bearer {KEY}"}
    svc = subprocess.Popen([sys.executable, pathlib.Path(__file__).with_name("service.py"), str(SERVICE), "6"], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        assert svc.stdout.readline() == "ready\n"
        for n in (1, 2, 3, 4, 5):
            assert urllib.request.urlopen(f"http://127.0.0.1:{SERVICE}/invoices/{n}").read() == str(n * 10).encode()
        time.sleep(1.2)  # one metric interval
        with pytest.raises(urllib.error.HTTPError):
            urllib.request.urlopen(f"http://127.0.0.1:{SERVICE}/invoices/999")
        assert svc.wait(20) == 0
    finally:
        svc.kill()
        svc.wait()

    row = wait("six requests", lambda: next((e for e in api("endpoints?service=billing")["endpoints"] if e["count"] == 6), None))
    assert row["op"] == "GET /invoices/{id}" and row["errors"] == 1
    queries = [q for q in api("queries?service=billing")["queries"] if q["statement"].startswith("SELECT")]
    assert [(q["statement"], q["count"]) for q in queries] == [("SELECT total FROM invoices WHERE id = ?", 6)]
    (group,) = api("errors?service=billing")["errors"]
    assert group["type"] == "LookupError" and "service.py" in api("errors/" + group["fingerprint"])["error"]["stack"]
    logs = api("logs?service=billing")["logs"]
    assert len(logs) == 6 and all(x["body"] == "invoice read" and x["trace_id"].strip("0") for x in logs)
    assert any(s["service"] == "billing" and s["host"] == "python-host" for s in api("hosts")["process_memory"])


def test_exit_is_quick_when_the_server_is_down():
    code = "import traceflow\ntraceflow.start('lonely', endpoint='http://127.0.0.1:7437')\nwith traceflow.span('x'): traceflow.logger().info('hello')\nprint('worked')"
    begin = time.monotonic()
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0 and out.stdout == "worked\n"
    assert time.monotonic() - begin < 12  # five seconds of flushing, plus start-up on a busy machine

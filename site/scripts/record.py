"""Records what the site shows from a running TraceFlow server.

    TRACEFLOW_PASSWORD=... python3 site/scripts/record.py http://localhost:7400 [alert id]

Everything comes from the demo shop in internal/demo: a load generator, five services and one injected fault in
payment. Nothing is edited by hand. The answers are only thinned: long values are cut and process IDs, paths and
addresses of the machine are left out.
"""
import http.cookiejar
import json
import os
import pathlib
import statistics
import sys
import urllib.parse
import urllib.request

base = sys.argv[1].rstrip("/") + "/api/v1/"
want = int(sys.argv[2]) if len(sys.argv) > 2 else 1
out = pathlib.Path(__file__).parent.parent / "data"
web = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def get(path, **q):
    url = base + path + ("?" + urllib.parse.urlencode(q) if q else "")
    with web.open(url) as r:
        return json.load(r)


web.open(urllib.request.Request(base + "login", json.dumps({"user": "admin", "password": os.environ["TRACEFLOW_PASSWORD"]}).encode(), {"Content-Type": "application/json"})).read()

alert = get(f"alerts/{want}")["alert"]
rc = alert["root_cause"]
svc, op = alert["service"], alert["op"]
onset, end = alert["onset_ns"] / 1e6, alert["resolved_ns"] / 1e6
fired = alert["fired_ns"] / 1e6
KEEP = {"db.system", "db.operation", "http.request.method", "http.route", "http.response.status_code", "url.path", "order.id", "card.network", "messaging.system", "messaging.destination.name", "retry", "sku", "items"}


def trace(tid):
    r = get(f"traces/{tid}")
    t = r["trace"]
    spans = []
    for s in t["spans"]:
        x = {k: s[k] for k in ("span_id", "parent_id", "service", "name", "kind", "op", "offset_ms", "duration_ms", "self_ms", "critical_ms", "depth", "children")}
        x["error"] = bool(s.get("error"))
        if s.get("db_statement"):
            x["db"] = s["db_statement"][:160]
        a = {k: v for k, v in (s.get("attrs") or {}).items() if k in KEEP}
        if a:
            x["attrs"] = a
        spans.append(x)
    logs = [{"at_ms": round(l["time_ns"] / 1e6 - t["start"], 2), "service": l["service"], "level": l["severity_text"], "body": l["body"], "span_id": l["span_id"]} for l in r["logs"]]
    return {"trace_id": tid, "duration_ms": t["root_duration_ms"], "spans": spans, "critical_path": t["critical_path"], "services": t["services"], "logs": logs}


def near(rows, mean):
    """The trace whose length is closest to the mean of its group, so that it is a typical one."""
    return min((t for t in rows if t["complete"]), key=lambda t: abs(t["duration_ns"] / 1e6 - mean))["trace_id"]


def traces(lo_ns, hi_ns):
    return [t for t in get("traces", service=svc, op=op, range=f"{int((hi_ns - lo_ns) / 1e9) + 1}s", to=int(hi_ns / 1e6), limit=200)["traces"]]


before = traces(rc["current"]["from_ns"] - int(120e9), rc["current"]["from_ns"] - int(5e9))
during = traces(rc["current"]["from_ns"], alert["resolved_ns"] - int(60e9))
slow = [t for t in during if t["duration_ns"] / 1e6 > rc["current_mean_ms"] / 2]
(out / "normal.json").write_text(json.dumps(trace(near(before, rc["baseline_mean_ms"])), separators=(",", ":")))
(out / "slow.json").write_text(json.dumps(trace(near(slow, rc["current_mean_ms"])), separators=(",", ":")))

# Five minutes before to three minutes after. Fine totals are merged after some hours, so the single requests are taken.
to = end + 180_000
dots = [[round(t["start_ns"] / 1e6 - onset), round(t["duration_ns"] / 1e6, 1), t["errors"]] for lo in range(int(onset - 300_000), int(to), 30_000)
        for t in get("traces", service=svc, op=op, range="30s", to=lo + 30_000, limit=120)["traces"]]
graph = get("map", range="15m", to=int(onset))
incident = {
    "service": svc, "op": op, "from_ms": -300_000, "to_ms": round(to - onset),
    "fired_ms": round(fired - onset), "resolved_ms": round(end - onset),
    "traces": sorted(dots), "root_cause": rc, "peak_ms": alert["peak"],
    "map": {"nodes": [{k: n[k] for k in ("service", "kind", "rate", "p95")} for n in graph["nodes"]], "edges": [{k: e[k] for k in ("service", "target", "protocol", "rate", "p95")} for e in graph["edges"]]},
}
(out / "incident.json").write_text(json.dumps(incident, separators=(",", ":")))
for f in ("normal", "slow"):
    t = json.loads((out / f"{f}.json").read_text())
    print(f, t["trace_id"], round(t["duration_ms"], 1), "ms", len(t["spans"]), "spans", [(s["service"], round(s["critical_ms"], 1)) for s in t["services"]], len(t["logs"]), "logs")
print("traces", len(dots), "median before", round(statistics.median(d[1] for d in dots if d[0] < 0), 1))

# TraceFlow

Observability for distributed applications: send it OpenTelemetry data, and when something gets slow it says which service the time went to.

![Alert page: checkout went from 0.2 s to about 8 s, with the time attributed to the payment service](docs/images/alert.png)

![The site: a checkout as slabs whose length is time, with the critical path as an orange line](docs/images/site.png)

## What it is

A checkout that normally takes 0.2 s suddenly takes 8. Every service involved looks slow, because each one is waiting for the next. TraceFlow receives the traces, metrics and logs of all of them, notices the change by itself, alerts, and splits the extra time between the services so that the shares add up to 100%.

It is a single binary with a built-in dashboard and an embedded database. Any standard OpenTelemetry SDK can send to it unmodified.

It explores the parts of tools like Jaeger, Grafana and Datadog that are easy to use and hard to get right: mergeable percentiles, critical paths, and alerting that does not cry wolf.

## See it work

You need Go 1.27 and Node 26.

    git clone https://github.com/Nishan3411/traceflow.git
    cd traceflow
    make demo

This starts TraceFlow and a shop made of five real processes (gateway, orders, inventory, payment, notification) that talk over HTTP. After two and a half minutes of normal traffic, card authorisation in the payment service starts taking 7.4 s. Open <http://127.0.0.1:7400> with the printed password and watch. The program prints what TraceFlow concluded and fails if payment is not ranked first:

```text
05:17:04  checkout latency alert fired 25.1s after onset

  gateway POST /checkout, mean of 80 baseline and 72 current traces

  service            before        now     change   share
  payment            103 ms     7.39 s     7.29 s   97.4%
  orders              15 ms     177 ms     162 ms    2.2%
  inventory           27 ms      59 ms      32 ms    0.4%
  gateway            7.6 ms     7.4 ms    -0.2 ms   -0.0%
  notification        14 ms      14 ms    -0.2 ms   -0.0%
  total              167 ms     7.65 s     7.49 s  100.0%

  payment is the most likely contributor, with 97% of the change. On average POST /checkout is 7.49 s slower (167 ms before, 7.65 s now), and 7.29 s of that falls in "authorize card".
  Confidence: strong. Timing evidence shows where the extra time was spent. It does not prove why.
```

That run was made from a fresh clone. Its alerts resolved 55 seconds after the repair. Everything in the demo is generated, and its alerts go to stand-ins inside the demo process.

## Features

- **Ingest**: OTLP over HTTP (protobuf and JSON) and gRPC, for traces, metrics and logs. Duplicates from exporter retries are dropped, and a full queue asks senders to retry.
- **Requests**: rate, errors and p50/p95/p99 per service and route, within 1% of the exact percentile.
- **Traces**: search, a waterfall with self time and critical path, the logs of the same trace, playback, and a slider that shows what a faster span would change.
- **One period for all pages**: live, dragged into the past, or played back.
- **Dashboards** put together from nine kinds of panels, and stored on the server.
- **Databases**: statements grouped with their literals removed, slowest first, and N+1 patterns with a sample trace.
- **Errors**: grouped by exception and code location, with first and last seen, stack traces, and regressions after a fix.
- **Service map** built from spans.
- **Hosts**: CPU and memory, from the server itself or from `traceflow agent` on other machines.
- **Incidents**: alerts that belong together, with how long it took to notice and to end them, and a report to copy.
- **Compare**: any endpoint, now against an earlier period.
- **Alerts**: threshold rules and anomaly detection, pending, firing and resolved states, signed webhooks, e-mail, and optional forwarding to a SentinelX server.
- **Likely cause**: services and operations ranked by how much of a latency change they account for, with the evidence and a confidence level.
- **SDKs** for Go and Python, thin layers over the official OpenTelemetry ones.

| | |
| --- | --- |
| ![Overview](docs/images/overview.png) | ![Trace waterfall](docs/images/trace.png) |
| ![Service map](docs/images/map.png) | ![Databases](docs/images/databases.png) |
| ![A dashboard](docs/images/dashboard.png) | ![Incidents](docs/images/incidents.png) |

## Run it for your own services

    make build
    ./bin/traceflow

The first start prints an admin password and an ingest key, once, together with the three variables that point an OpenTelemetry SDK at it:

    export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:7400
    export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
    export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer tf_ingest_..."

### Go

```go
import traceflow "github.com/Nishan3411/traceflow/sdk/go"

stop, err := traceflow.Start(ctx, "orders")
defer stop(context.Background())

db, err := traceflow.OpenDB("sqlite", "orders.db", "sqlite", "orders") // traced database/sql
http.ListenAndServe(addr, traceflow.Middleware(mux))                   // traced handlers, panics recorded
```

### Python

```python
import traceflow

traceflow.start("billing")
app = traceflow.wsgi(app)  # or traceflow.asgi(app)
db = traceflow.instrument_db(sqlite3.connect(path), "sqlite")  # any DB-API connection
```

The SDKs are not published to a package index; use them from `sdk/`.

### Without an SDK

```console
$ curl http://127.0.0.1:7400/v1/traces -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "resourceSpans": [{"resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "billing"}}]},
    "scopeSpans": [{"spans": [{"traceId": "5b8efff798038103d269b633813fc60c", "spanId": "eee19b7ec3c1b174",
      "name": "SELECT invoices", "kind": 3, "startTimeUnixNano": "1798587572000000000", "endTimeUnixNano": "1798587572042000000",
      "attributes": [{"key": "db.system.name", "value": {"stringValue": "postgresql"}},
        {"key": "db.query.text", "value": {"stringValue": "SELECT * FROM invoices WHERE email = '\''a@b.example'\'' AND id IN (4, 8, 15)"}}]}]}]}]}'
{}
```

Reading it back (excerpt) shows that the literals never reached the disk:

```console
$ curl -s http://127.0.0.1:7400/api/v1/traces/5b8efff798038103d269b633813fc60c -H "Authorization: Bearer $READ_KEY"
{"trace": {"spans": [{"name": "SELECT invoices", "service": "billing", "self_ms": 42,
  "db_statement": "SELECT * FROM invoices WHERE email = ? AND id IN (?)", ...
```

Create read keys under Settings. The API behind the dashboard is JSON under `/api/v1/`: `services`, `endpoints`, `traces`, `map`, `queries`, `errors`, `logs`, `hosts`, `alerts`, `rootcause` and others, each with `?range=15m`. TraceFlow's own metrics are at `/metrics`.

Settings are environment variables, listed in [.env.example](.env.example).

## How it works

```mermaid
flowchart LR
  A[Services with any<br>OpenTelemetry SDK] -->|OTLP HTTP or gRPC| B[Decode, strip<br>SQL literals]
  H[traceflow agent] -->|OTLP| B
  B --> Q[Bounded queue]
  Q -->|batches| S[(SQLite: spans, logs,<br>metrics, rollups)]
  S --> D[Anomaly detection<br>and threshold rules]
  D --> R[Critical-path<br>comparison]
  R --> C[(SQLite: alerts,<br>outbox, users)]
  C --> N[Webhook, e-mail,<br>SentinelX]
  S --> P[JSON API and<br>live events]
  C --> P
  P --> U[Dashboard]
```

The main decisions, with the reasoning in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md):

- **Attribution uses the critical path, not span durations.** When a leaf slows down, all its callers slow down with it. Critical-path segments partition a request exactly, so the change in latency divides between services with nothing counted twice.
- **Percentiles are stored as mergeable sketches.** Averaging p99 values is wrong. Merging log-bucketed histograms is exact up to the 1% bucket width, over any time range.
- **Raw spans and aggregates commit together.** A unique index makes retries harmless, so request counts are right even when exporters resend.
- **The anomaly baseline is a median, not a mean**, so an incident cannot raise its own baseline and hide.
- **SQLite, not a cluster.** One file and no services to operate, at the price of a single writer and a single machine. Storage is behind an interface, and SQLite is the only implementation.
- **Acknowledge when queued, not when committed.** Exporters see little latency, and a crash can lose about 200 ms of accepted data.

## Tests and measurements

All numbers were measured on an Apple M5 laptop (10 cores, 16 GB).

    make test          # Go unit tests and vet
    make race          # the same with the race detector
    make e2e           # real processes: incident, OTLP, access control, restart, agent
    make web-test      # tsc and vitest
    make python-test   # Python SDK, including a run against a real server
    make site          # the public site, and its check in Chromium
    (cd web && BASE=http://127.0.0.1:7400 PASSWORD=... npm run check)   # the dashboard, with the demo running

| Suite | Result on 31 December 2026 |
| --- | --- |
| Go unit tests with the race detector | 77 passed in the server, 5 in the Go SDK |
| End-to-end | 5 passed in 52 s |
| Dashboard, logic | 24 passed, no type errors |
| Dashboard, in Chromium | 40 views at 11 sizes, accessibility rules in both themes, 23 tasks, no problems |
| Site, in Chromium | 3 pages at 11 sizes, accessibility rules, main task, no problems |
| Python SDK | 8 passed |

The end-to-end incident test runs the shop with its delays scaled to a tenth and checks detection, the ranking, the alert messages (webhook, mail and SentinelX stand-ins), and resolution. The restart test sends 10,000 spans, stops the server with SIGTERM right after the last acknowledgement, and finds all of them after a restart and again in a restored backup.

The two Chromium rows are checks with rules and scripts. Nobody has tried either interface with a screen reader, or in another browser.

**Ingest and queries** (`make bench`, measured on 30 December 2026): 1,000,000 spans in 100,000 traces spread over an hour, sent over OTLP/HTTP by 8 exporters, 500 spans per request. The load generator shares the machine with the server; nothing else heavy was running. Of two runs, the slower figure of each row is shown.

| | |
| --- | --- |
| Ingest, until the last span was committed | 139,017 spans/s |
| Requests answered 429 and retried | 1,472 |
| Storage, with indexes and rollups | 302 bytes per span |

| Query, whole HTTP round trip, 200 samples | p50 | p95 | p99 |
| --- | ---: | ---: | ---: |
| Trace by ID | 0.3 ms | 0.7 ms | 1.1 ms |
| Newest 50 traces of a service | 0.2 ms | 0.2 ms | 0.3 ms |
| Slowest 50 traces of a service | 54.9 ms | 57.0 ms | 68.4 ms |
| Service overview | 51.7 ms | 54.0 ms | 64.5 ms |
| Endpoint table with percentiles | 3.3 ms | 4.8 ms | 5.1 ms |
| Service map | 4.4 ms | 5.8 ms | 6.0 ms |

The exporters outran the server here, and the 429 answers are the back-pressure working as intended. Finding the slowest traces scans the time range, which is why it is the slow one.

**Anomaly detection** (`make eval`): simulated traffic with labelled incidents and with harmless surges and blips, 110 series-days. The settings were tuned on seeds 1 to 5 and measured on seeds 1000 to 1009.

| | Incidents found | False alarms per series-day |
| --- | ---: | ---: |
| TraceFlow | 786 of 802 (98.0%) | 0.02 |
| Mean plus 3 standard deviations, same agreement rule | 688 of 802 (85.8%) | 0.87 |

Median delay to detection was 50 s with 10 s buckets, against 30 s for the simpler method, which also found slightly more traffic drops (220 of 220 against 218). The simulation is mine, so read this as a comparison of methods and not as a promise about real traffic.

## Limitations

- **One machine.** No clustering or replication, and no ClickHouse or other storage adapter.
- **Fast endpoints on a busy machine can alert.** A page that takes 9 ms and then 21 ms because the host is loaded is a real change, and is reported as one. This happened in a demo run on the development laptop. There is no setting yet for a larger minimum change.
- **No daily or weekly seasonality.** The baseline is the last 120 normal buckets, and a lasting change becomes the new normal after 360 buckets (an hour by default).
- **Request rates come from spans**, so sampling in the SDK lowers them.
- **Requests in progress are invisible** until they finish, because that is when SDKs send spans.
- The likely cause is where the time went. It is not proof of why.
- OTLP has no identity for logs and delta metrics, so a retried batch can count those twice. The legacy Summary metric type is rejected. Percentiles of histogram metrics are approximate.
- Everyone who signs in sees all data. The two roles are viewer and admin.
- A Python server that forks workers must call `traceflow.start` in each worker.
- **Written but not tested for real**: the container has run on linux/arm64 only, webhook and SMTP delivery ran only against local stand-ins, SentinelX delivery was tried once against a real SentinelX, and the optional Claude explanation ran only against a stand-in API. Without a key, a local template writes the explanation and the page says so.

Before exposing it to a network, read [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). It covers TLS, backups, upgrades and what to do before real use.

## Project layout

    cmd/traceflow        the server, agent and admin commands
    cmd/demo, cmd/shop   the demo and its five services
    cmd/bench            ingest and query benchmark
    cmd/anomaly-eval     detector evaluation
    internal/otlp        OTLP decoding and conversion
    internal/ingest      receivers and the bounded queue
    internal/store       storage interface, and sqlite/ which implements it
    internal/tracetree   self time, clock skew, critical path
    internal/sketch      mergeable quantile sketch
    internal/anomaly     detector and simulator
    internal/rootcause   attribution of latency changes
    internal/alert       rules and alert states; notify/ delivers them
    sdk/go, sdk/python   SDKs
    test/e2e             tests against real processes
    web                  dashboard (Next.js, exported to static files)
    site                 public website, built from recorded data

## Roadmap

- A per-rule minimum change for anomaly alerts.
- Seasonal baselines.
- Tail sampling, to keep slow and failed traces longer than ordinary ones.
- A columnar storage adapter behind the existing interface.

## Licence

[MIT](LICENSE)

# How TraceFlow works

This document explains the engine: what happens to a span from the socket to an
alert, and why each part is built the way it is. Package names are relative to
`internal/`.

## One process, two databases

`cmd/traceflow` is a single Go binary. It serves OTLP over HTTP and gRPC, the
JSON API, the live event stream and the dashboard, which is a static Next.js
export embedded with `go:embed`. State is in two SQLite files:

| File | Holds | If lost |
| --- | --- | --- |
| `telemetry.db` | spans, logs, metrics, rollups, error groups | history |
| `control.db` | users, sessions, keys, rules, alerts, notification outbox | configuration |

They are separate because their write patterns are opposite. Telemetry is one
long stream of large batches. Control data is small transactions that must not
wait behind that stream: a sign-in or an alert transition should not queue
behind an 8,000-span write.

## Ingest (`otlp`, `ingest`)

1. **Decode.** Protobuf and JSON both become the generated OTLP messages. OTLP
   JSON writes trace and span IDs in hex where protobuf's JSON mapping expects
   base64, so IDs are rewritten before decoding. That rewriter is fuzz tested.
   The size limit applies after decompression, which stops a gzip bomb.
2. **Convert.** Old and new semantic-convention names map to one model
   (`http.method` and `http.request.method`, `db.statement` and `db.query.text`).
   SQL literals are stripped here, before anything reaches a disk, and
   attributes whose names look like credentials are masked. Path segments that
   look like identifiers become `{id}` when no route is given.
3. **Queue.** `Pipeline` merges many small exports into one transaction, at 8,000
   records or 200 ms, whichever is first. The queue has a record limit. Past it,
   HTTP answers 429 with `Retry-After` and gRPC answers `UNAVAILABLE`. OTLP
   exporters retry both, so a burst waits at the sender and memory stays bounded.

An export is acknowledged once queued, not once committed. A crash can lose up
to about 200 ms plus one write of acknowledged data; a normal stop drains the
queue. Waiting for the commit would tie exporter latency to disk latency, which
is a poor trade for telemetry and would be the wrong one for payments.

## Storage (`store`, `store/sqlite`)

`store.Store` is the interface; SQLite is the only implementation.

**Exactly-once rollups.** Exporters retry, so spans arrive at least once. A
unique index on `(trace_id, span_id)` rejects repeats, and the rollups, trace
summaries and error groups derived from a batch count only spans that were
really inserted, in the same transaction. A retry therefore changes nothing, and
a crash never leaves aggregates that disagree with raw data. Logs and delta
metrics have no identity in OTLP, so a retried batch of those can be counted
twice.

**One writer.** SQLite allows one, so there is one, fed by the pipeline. Six
reader connections see consistent snapshots through WAL. Maintenance works in
chunks of 4,000 rows, so ingest waits for milliseconds.

**Percentiles (`sketch`).** A p99 cannot be averaged. Every rollup row stores a
log-bucketed histogram in the style of DDSketch (Masson, Rim and Lee, VLDB 2019)
where value v falls in bucket ceil(log_g v), g = (1+a)/(1-a), a = 0.01. A reported
quantile is within 1% of the exact value at rank ceil(q n). Merging is addition,
so the p99 of an hour built from 360 rows equals the p99 of a sketch that saw
every request.

**Downsampling.** Rollups move from the finest bucket (10 s by default) to one
minute after 3 hours and to one hour after 3 days. A merge inserts the coarse row
and deletes the fine ones in one transaction, so any request is counted at
exactly one resolution and a query can span all three.

**Cardinality.** A service that puts IDs in span names cannot create unlimited
rollup series: past 300 operations per service, new names count as `(other)`.

## Traces (`tracetree`)

`Build` links spans by parent, tolerates missing parents, duplicates and cycles,
and uses an explicit stack because a trace may be a chain of thousands.

**Clock skew.** If a server span lies outside its client span, the hosts' clocks
disagree. It is centred in its parent, as Jaeger does. Message consumers are left
alone, since they legitimately start after the producer ends.

**Self time** is the span minus the *union* of its children. Subtracting the sum
would go negative with parallel children.

**Critical path.** Walk backwards from the end of the root. At each instant, the
request was waiting for the child that finished last before it; the gap between
that child's end and the instant belongs to the parent. Recurse into the child.
The resulting segments partition the root exactly: no gap, no overlap, and the
lengths add up to its duration.

**A bug worth knowing about.** The first full-speed demo blamed `orders` with 73%
and gave the slow `payment` 26%. OpenTelemetry SDKs take a span's start from the
wall clock and its length from the monotonic clock. While the operating system
slews the wall clock, the two drift by up to 500 parts per million, so a 7.5 s
call appeared to end 2 to 22 microseconds *after* the next call began. The path
then treated the two as parallel and charged all 7.5 s to their parent. Of 43
traces inspected, 28 had such an overlap, and exactly those were misattributed.
`clockSlack` now accepts an overlap of min(d/10, 100 µs + d/1000), and a test
reproduces the case. Tests with scaled-down delays had passed, because the drift
over 0.75 s is too small to cross the next start.

## Service map, databases, errors

**Edges** need both sides of a call, and those arrive in different requests in
any order. Each side waits in memory for up to 30 s. A client span with no match
becomes an edge to an external service or database. Only the map depends on this
state, so a crash costs it a few seconds and touches nothing else.

**Queries (`sqlnorm`).** A lexer replaces literals and collapses `IN` lists and
multi-row inserts. It is not a parser, because it has to survive every dialect
and statements truncated by an SDK. An unterminated string is treated as running
to the end, so its content cannot leak. N+1 detection looks for one normalised
statement repeated under one parent span.

**Errors (`errgroup`).** The fingerprint is service, exception type and the top
application frames, without line numbers, so it survives edits elsewhere in the
file. Without a stack, the message with its variable parts masked stands in. An
error seen again after being resolved reopens as a regression.

## Anomaly detection (`anomaly`)

Each complete bucket is compared with the median and the median absolute
deviation (MAD) of up to 120 earlier normal buckets.

| Metric | Test | Must also be |
| --- | --- | --- |
| Latency | robust z-score above 4 on log(p95) or log(p50) | 1.5 times the median, and 1 ms more |
| Error rate | one-sided binomial score above 4 against the pooled rate | 5 points higher, 2 failures or more |
| Traffic drop | robust z-score above 4, spread at least Poisson | under a third of the median |

- *Median and MAD, not mean and deviation*: an incident inflates a standard
  deviation and so hides its own continuation.
- *Log scale*: latency noise is multiplicative.
- *A minimum effect*: with enough traffic a 4% change is significant, and nobody
  wants to be paged for it.
- *Agreement*: 3 of the last 4 buckets for latency and errors, 5 of 5 for traffic.
- *Sample size*: under 5 requests a bucket is not judged. Quiet endpoints are
  judged on wider buckets, trading reaction time for a usable sample.
- Outliers do not enter the baseline.

There is no detector state: each evaluation replays the last 360 buckets from
storage. A restart loses nothing, and the evaluation harness runs the same code as
production.

## Root cause (`rootcause`)

For a slow operation, take traces from before the onset and traces from during
the incident. Because critical-path segments partition a request, the change in
mean latency equals the sum over operations of (mean critical time now − before).
Each operation has a share, the shares add up to 100%, and nothing is counted
twice. Comparing raw span durations fails here: when a leaf slows down, all its
ancestors slow down with it.

Requests from the time of earlier alerts are left out of the baseline. Without
that, the second of two similar incidents would be compared with the first and
blamed on whatever differed between them. If fewer than five requests would
remain, they are used after all. The result says when some were left out.

Two guards support the ranking. *Separation* is the probability that a random
current trace spends longer there than a random baseline trace (Mann-Whitney U
over nm), so one extreme trace cannot win. *Confidence* is strong only with at
least 20 traces per side, a share of 50% and a separation of 0.9.

The output says "likely contributor". It shows where the extra time was spent,
which is not always why: a slow callee may be slow because its caller sent it
different work.

## Alerting (`alert`, `notify`)

Rules are evaluated every 5 seconds. One series under one rule is one state
machine:

    (none) --breach--> pending --held for its duration--> firing --clear for a while--> resolved
                       pending --clear--> (none)

The rule and series form the fingerprint, so an ongoing problem is one alert.
Clearing has its own delay, so a value that wobbles around a threshold does not
produce a stream of messages. Latency alerts carry a root-cause ranking, which is
refreshed while evidence grows.

A state change and its outgoing messages commit in one transaction (an outbox).
A dispatcher sends them with exponential backoff. Delivery is at least once; a
delivery ID lets a receiver drop repeats. Webhooks are signed with HMAC-SHA256
over a timestamp and the body, and redirects are not followed, since a redirect
could carry the signature elsewhere.

## The dashboard (`web`, `api`)

The pages read the JSON API and keep no state of their own on the server, except
dashboards, which are rows in `control.db`. Three decisions matter:

- *One period for all pages.* It is in the URL, so a copied link shows the same
  thing to somebody else.
- *An even sample for the scatter plot.* A busy hour has more requests than a
  plot has room for, and the newest 200 would show only its last minute.
  `traces?spread=1` counts the matches first and then takes every k-th one, chosen
  by start time. The slowest ones are fetched separately, so none is missed.
- *The critical path exists twice.* `web/lib/critical.ts` repeats
  `internal/tracetree` so that a reader can change a span and see the result at
  once. A test compares it with the server's values for two recorded requests.

## Live updates (`hub`)

Server-Sent Events, not WebSockets: traffic goes one way and browsers reconnect
by themselves. An event says only what changed, and the page fetches the data. A
slow browser loses its oldest events, which costs freshness and never
correctness, and it cannot slow ingest down.

## Security

- Loopback by default. Passwords use argon2id. Sessions and keys are stored as
  hashes. Ingest keys cannot read; read keys cannot ingest or administer.
- Cookies are `HttpOnly` and `SameSite=Strict`, and writes check
  `Sec-Fetch-Site` or `Origin`. The content security policy allows inline scripts
  only by hash.
- All SQL is parameterised. Ten failed sign-ins within five minutes block an
  address until the window has passed.
- Error messages, SQL text and service names are attacker-controlled input:
  the dashboard renders them as text, and mail headers strip line breaks.

## Explanations (`explain`)

A local template turns the ranking into prose, and the page labels it as local.
With `ANTHROPIC_API_KEY` set, the same structured result goes to the Claude API;
if that fails, the template is used and the page says so. This path has been
tested against a stand-in server only, not the real API.

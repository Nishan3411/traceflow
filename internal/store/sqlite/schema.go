package sqlite

// Each migration runs once, in order, and is recorded in user_version. Never
// edit one that has shipped; append instead.
var migrations = []string{`
CREATE TABLE names (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);

CREATE TABLE resources (id TEXT PRIMARY KEY, attrs TEXT NOT NULL) WITHOUT ROWID;

-- Rows are appended in arrival order, so the rowid doubles as the retention
-- order. The unique index makes ingest idempotent and serves trace lookups.
CREATE TABLE spans (
  id INTEGER PRIMARY KEY,
  trace_id BLOB NOT NULL, span_id BLOB NOT NULL, parent_id BLOB,
  service INTEGER NOT NULL, op INTEGER NOT NULL, kind INTEGER NOT NULL,
  start_ns INTEGER NOT NULL, dur_ns INTEGER NOT NULL, error INTEGER NOT NULL,
  data BLOB NOT NULL
);
CREATE UNIQUE INDEX spans_trace ON spans(trace_id, span_id);
CREATE INDEX spans_entry ON spans(service, op, start_ns) WHERE kind IN (2, 5);

CREATE TABLE traces (
  trace_id BLOB PRIMARY KEY,
  start_ns INTEGER NOT NULL, end_ns INTEGER NOT NULL,
  root_service INTEGER, root_op INTEGER, root_dur INTEGER,
  spans INTEGER NOT NULL, errors INTEGER NOT NULL,
  services TEXT NOT NULL            -- ",3,17," so that LIKE finds one member
) WITHOUT ROWID;
CREATE INDEX traces_start ON traces(start_ns);

CREATE TABLE rollups (
  kind INTEGER NOT NULL, bucket INTEGER NOT NULL,
  k1 INTEGER NOT NULL, k2 INTEGER NOT NULL, k3 INTEGER NOT NULL,
  res INTEGER NOT NULL,             -- bucket width in ns
  count INTEGER NOT NULL, errors INTEGER NOT NULL, sum_ns REAL NOT NULL,
  min_ns INTEGER NOT NULL, max_ns INTEGER NOT NULL,
  sketch BLOB NOT NULL, exemplar BLOB,
  PRIMARY KEY (kind, bucket, k1, k2, k3, res)
) WITHOUT ROWID;
CREATE INDEX rollups_age ON rollups(res, bucket);

CREATE TABLE statements (hash TEXT PRIMARY KEY, system TEXT NOT NULL, text TEXT NOT NULL, op TEXT NOT NULL) WITHOUT ROWID;

CREATE TABLE nplusone (
  service INTEGER NOT NULL, op INTEGER NOT NULL, hash TEXT NOT NULL,
  traces INTEGER NOT NULL, repeats INTEGER NOT NULL, max_repeats INTEGER NOT NULL, total_ns INTEGER NOT NULL,
  first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, sample BLOB NOT NULL,
  PRIMARY KEY (service, op, hash)
) WITHOUT ROWID;

CREATE TABLE errors (
  fingerprint TEXT PRIMARY KEY, service INTEGER NOT NULL, op TEXT NOT NULL,
  type TEXT NOT NULL, message TEXT NOT NULL, stack TEXT NOT NULL,
  count INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  trace_id BLOB, span_id BLOB,
  status TEXT NOT NULL DEFAULT 'open', resolved_at INTEGER NOT NULL DEFAULT 0, regressed INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE logs (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, service INTEGER NOT NULL, host TEXT NOT NULL,
  severity INTEGER NOT NULL, sev_text TEXT NOT NULL, body TEXT NOT NULL, attrs TEXT,
  trace_id BLOB, span_id BLOB
);
CREATE INDEX logs_ts ON logs(ts);
CREATE INDEX logs_trace ON logs(trace_id) WHERE trace_id IS NOT NULL;

CREATE TABLE series (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, service TEXT NOT NULL, host TEXT NOT NULL, attrs TEXT NOT NULL,
  type TEXT NOT NULL, unit TEXT NOT NULL,
  UNIQUE (name, service, host, attrs)
);
CREATE TABLE points (
  series INTEGER NOT NULL, bucket INTEGER NOT NULL, res INTEGER NOT NULL,
  count INTEGER NOT NULL, sum REAL NOT NULL, min REAL NOT NULL, max REAL NOT NULL,
  last REAL NOT NULL, last_ns INTEGER NOT NULL, sketch BLOB,
  PRIMARY KEY (series, bucket, res)
) WITHOUT ROWID;
CREATE INDEX points_age ON points(res, bucket);
`}

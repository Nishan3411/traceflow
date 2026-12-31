# Deployment

TraceFlow is one process with one data directory. It needs no other service.

> The container was built and run on linux/arm64: health check, ingest, and a
> restart with the data kept. It has not been tried on linux/amd64, where only the
> cross-compile was checked. Everything under
> "Local run" and "Backup and restore" is covered by automated tests.

## Local run

    make build
    ./bin/traceflow

The first start prints an admin password and an ingest key, once. It listens on
<http://127.0.0.1:7400> (dashboard, API, OTLP/HTTP) and `127.0.0.1:7401`
(OTLP/gRPC), and writes to `./data`.

Settings are environment variables; `.env.example` lists all of them. The server
does not read `.env` itself:

    cp .env.example .env        # then edit
    set -a; . ./.env; set +a
    ./bin/traceflow

SIGTERM or Ctrl-C stops it cleanly: requests in progress finish, the queue is
written, then it exits. Allow 30 seconds before killing it.

## Container run

    docker compose up --build -d
    docker compose logs traceflow     # first start: password and ingest key

The image runs as user 10001 with a read-only root file system and no
capabilities. Data is in the named volume `traceflow-data`. Ports are published on
loopback only. Generated secrets stay in the container log, so for anything but a
trial set `TRACEFLOW_ADMIN_PASSWORD` and `TRACEFLOW_INGEST_KEY` in `.env`.

The server listens on `0.0.0.0` inside the container. Outside one, keep the
default of `127.0.0.1` and put a proxy in front.

## TLS through a reverse proxy

TraceFlow speaks plain HTTP. Passwords, session cookies and ingest keys must not
cross a network that way. With Caddy:

    traceflow.example.com {
        reverse_proxy 127.0.0.1:7400 {
            header_up X-Forwarded-For {remote_host}
            flush_interval -1
        }
    }

and set:

    TRACEFLOW_PUBLIC_URL=https://traceflow.example.com
    TRACEFLOW_SECURE_COOKIE=true
    TRACEFLOW_TRUST_PROXY=true

`TRUST_PROXY` makes the sign-in limiter use the last `X-Forwarded-For` address.
Set it only when a proxy writes that header, or clients can forge it.
`flush_interval -1` keeps live updates from being buffered; with nginx use
`proxy_buffering off` for `/api/v1/events`. gRPC needs its own HTTP/2 route to
port 7401, or set `TRACEFLOW_GRPC_ADDR=off` and use OTLP/HTTP. The proxy
configuration above is an example and has not been run.

## Monitoring TraceFlow

- `GET /healthz` answers 200 while the server works, and `traceflow healthcheck`
  wraps it for container probes.
- `GET /metrics` is in Prometheus format. Set `TRACEFLOW_METRICS_TOKEN` to require
  a token. Watch `traceflow_ingest_queue_records` (rising means the disk cannot
  keep up), `traceflow_ingested_total{result="dropped"}` (should stay at 0),
  `traceflow_store_bytes` and `traceflow_notifications_total{result!="sent"}`.

Measure disk needs with your own traffic. The benchmark used about 300 bytes per
span, and spans with more attributes take more. `TRACEFLOW_MAX_DB_MB` sets a
ceiling.

## Backup and restore

A running server can be backed up:

    ./bin/traceflow backup /backups/2026-12-30

This writes consistent copies of `control.db` and `telemetry.db`. The directory
must not already hold them. In the container, write below `/data` and copy out:

    docker compose exec traceflow traceflow backup /data/backup-1
    docker compose cp traceflow:/data/backup-1 ./backup-1

Do not copy the live files with `cp`: recent commits are in the `-wal` file.

To restore, stop the server, put both files in an empty data directory and start
it with `TRACEFLOW_DATA_DIR` pointing there. Backups hold password hashes,
telemetry and alert history, so protect them like the original.

Lost the admin password? With the server stopped or running:

    ./bin/traceflow user admin admin     # reads the new password from standard input

## Upgrade

1. Take a backup.
2. Stop the old version, replace the binary (or rebuild the image), start it.

Schema migrations run at start, in order, each in a transaction. There are no
downgrades: to go back, restore the backup with the old binary. Exporters retry
while the server is down, but not for long (the Go SDK gives up after a minute by
default), and then drop data.

## The public site

`site/` is separate from the program and optional. It shares
components with the dashboard, so run `npm ci` in both `web` and `site`. Then
`npm run build` in `site` writes static files to `site/out`, which any web server or static host
can serve. For a path below the domain, such as GitHub Pages, set
`SITE_BASE=/traceflow` for the build. It has not been deployed so far.

Its data was recorded from the demo. After a change of the analysis, start the
demo, wait until the first incident is over and run
`TRACEFLOW_PASSWORD=... python3 site/scripts/record.py http://127.0.0.1:7400 1`,
where 1 is the number of the alert.

## Before real use

This is a portfolio project. It has not been audited or run under production
load. At least:

- Build and test the container on your platform.
- Terminate TLS, and set the three proxy settings above.
- Set your own secrets, and give each service its own ingest key so that one can
  be revoked (Settings, or `POST /api/v1/keys`).
- Decide what telemetry may contain. The values in database statements, query
  parameters and attributes named like credentials are removed, but log messages, exception messages and URL paths are
  stored as sent. Anyone who can sign in can read them all; there are no
  per-team permissions.
- Set retention and a size limit, watch the disk, and schedule and rehearse
  backups. There is no replication: one machine is one point of failure.
- Send a test alert to your real webhook and mail server. Both were tested
  against local stand-ins only.
- Watch TraceFlow from somewhere else. It cannot report its own outage.

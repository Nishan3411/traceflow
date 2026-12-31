VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
DIST := internal/webui/dist

.PHONY: all build web run demo test e2e race web-test python-test site eval bench vet clean

all: build

node_modules_stamp := web/node_modules/.package-lock.json
$(node_modules_stamp): web/package-lock.json
	cd web && npm ci --no-audit --no-fund
	touch $@

# The dashboard is exported to static files and embedded in the binary.
web: $(node_modules_stamp)
	cd web && NEXT_TELEMETRY_DISABLED=1 npm run build
	find $(DIST) -mindepth 1 ! -name .gitignore ! -name placeholder.html -delete
	cp -R web/out/. $(DIST)/

build: web
	go build -p 3 -trimpath -ldflags "-X main.version=$(VERSION)" -o bin/ ./cmd/...

run: build
	./bin/traceflow

demo: build
	./bin/demo

vet:
	go vet ./...
	cd sdk/go && go vet ./...

test: vet
	go test -p 3 ./internal/...
	cd sdk/go && go test ./...

race:
	go test -race -p 3 ./internal/...
	cd sdk/go && go test -race ./...

# Real processes on ports 7420 to 7434. Takes about a minute.
e2e:
	go test -count=1 -timeout 5m ./test/e2e

web-test: $(node_modules_stamp)
	cd web && npm run typecheck && npm test

python-test: bin/traceflow
	cd sdk/python && uv venv --quiet --allow-existing --python 3.12 .venv && uv pip install --quiet -r requirements.txt -e . && .venv/bin/python -m pytest -q

# The public site, from recorded data. It shares components with the dashboard. Needs `npx playwright install chromium` once.
site: $(node_modules_stamp)
	cd site && npm ci --no-audit --no-fund && npm run typecheck && NEXT_TELEMETRY_DISABLED=1 npm run build && npm run check

bin/traceflow:
	go build -p 3 -o bin/ ./cmd/traceflow

eval:
	go run ./cmd/anomaly-eval

# A million spans into a real server process on port 7430. Needs about 1 GB of disk.
bench:
	go build -p 3 -o bin/ ./cmd/traceflow ./cmd/bench
	./bin/bench

clean:
	rm -rf bin web/out web/.next

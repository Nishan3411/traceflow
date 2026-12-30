# Built and run once with Docker 29.5 on linux/arm64 (Colima), 30 December 2026.
FROM node:26.15.0-alpine@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3 AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN NEXT_TELEMETRY_DISABLED=1 npm run build

FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS build
WORKDIR /src
COPY go.mod go.sum ./
COPY sdk/go/go.mod sdk/go/go.sum ./sdk/go/
RUN go mod download
COPY cmd/ cmd/
COPY internal/ internal/
COPY sdk/go/ sdk/go/
COPY --from=web /src/web/out/ internal/webui/dist/
ARG VERSION=container
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/traceflow ./cmd/traceflow

FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
RUN apk add --no-cache ca-certificates \
 && adduser -D -H -u 10001 traceflow \
 && install -d -o traceflow -g traceflow -m 0700 /data
COPY --from=build /out/traceflow /usr/local/bin/traceflow
USER 10001
# All interfaces inside the container; docker-compose.yml publishes to loopback.
ENV TRACEFLOW_ADDR=0.0.0.0:7400 TRACEFLOW_GRPC_ADDR=0.0.0.0:7401 TRACEFLOW_DATA_DIR=/data
VOLUME /data
EXPOSE 7400 7401
HEALTHCHECK --interval=15s --timeout=4s --start-period=10s --retries=3 CMD ["traceflow", "healthcheck"]
ENTRYPOINT ["traceflow"]

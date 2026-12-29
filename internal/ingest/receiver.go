package ingest

import (
	"compress/gzip"
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	collogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	colmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	rpcstatus "google.golang.org/genproto/googleapis/rpc/status"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	_ "google.golang.org/grpc/encoding/gzip" // clients may compress
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"

	"github.com/Nishan3411/traceflow/internal/otlp"
	"github.com/Nishan3411/traceflow/internal/store"
	"github.com/Nishan3411/traceflow/internal/telemetry"
)

// Authorize decides whether an ingest key is valid.
type Authorize func(key string) bool

type Receiver struct {
	Pipe     *Pipeline
	Auth     Authorize
	Metrics  *telemetry.Metrics
	MaxBytes int64 // limit for a request body, applied after decompression
}

// accept converts and queues one export. It is shared by HTTP and gRPC.
func (r *Receiver) accept(req proto.Message) (proto.Message, error) {
	now := time.Now()
	b := &store.Batch{}
	var rej otlp.Rejected
	var resp proto.Message
	var signal string
	switch q := req.(type) {
	case *coltrace.ExportTraceServiceRequest:
		signal = "spans"
		b.Spans, rej = otlp.Spans(q, now)
		out := &coltrace.ExportTraceServiceResponse{}
		if rej.Count > 0 {
			out.PartialSuccess = &coltrace.ExportTracePartialSuccess{RejectedSpans: rej.Count, ErrorMessage: rej.Reason}
		}
		resp = out
	case *colmetrics.ExportMetricsServiceRequest:
		signal = "metrics"
		b.Metrics, rej = otlp.Metrics(q, now)
		out := &colmetrics.ExportMetricsServiceResponse{}
		if rej.Count > 0 {
			out.PartialSuccess = &colmetrics.ExportMetricsPartialSuccess{RejectedDataPoints: rej.Count, ErrorMessage: rej.Reason}
		}
		resp = out
	case *collogs.ExportLogsServiceRequest:
		signal = "logs"
		b.Logs, rej = otlp.Logs(q, now)
		out := &collogs.ExportLogsServiceResponse{}
		if rej.Count > 0 {
			out.PartialSuccess = &collogs.ExportLogsPartialSuccess{RejectedLogRecords: rej.Count, ErrorMessage: rej.Reason}
		}
		resp = out
	}
	if rej.Count > 0 {
		r.Metrics.Ingested.WithLabelValues(signal, "rejected").Add(float64(rej.Count))
	}
	return resp, r.Pipe.Submit(b)
}

// Register mounts the standard OTLP/HTTP paths.
func (r *Receiver) Register(mux *http.ServeMux) {
	mux.Handle("POST /v1/traces", r.handler("traces", func() proto.Message { return &coltrace.ExportTraceServiceRequest{} }))
	mux.Handle("POST /v1/metrics", r.handler("metrics", func() proto.Message { return &colmetrics.ExportMetricsServiceRequest{} }))
	mux.Handle("POST /v1/logs", r.handler("logs", func() proto.Message { return &collogs.ExportLogsServiceRequest{} }))
}

func (r *Receiver) handler(signal string, newReq func() proto.Message) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		mediaType := otlp.ContentProtobuf
		if strings.HasPrefix(req.Header.Get("Content-Type"), otlp.ContentJSON) {
			mediaType = otlp.ContentJSON
		}
		reply := func(code int, m proto.Message) {
			r.Metrics.Requests.WithLabelValues("http", signal, strconv.Itoa(code)).Inc()
			w.Header().Set("Content-Type", mediaType)
			w.WriteHeader(code)
			w.Write(otlp.Marshal(mediaType, m))
		}
		fail := func(code int, c codes.Code, msg string) {
			reply(code, &rpcstatus.Status{Code: int32(c), Message: msg})
		}
		if !r.Auth(keyFrom(req.Header.Get("Authorization"), req.Header.Get("X-Api-Key"))) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			fail(http.StatusUnauthorized, codes.Unauthenticated, "missing or invalid ingest key")
			return
		}
		var body io.Reader = http.MaxBytesReader(w, req.Body, r.MaxBytes)
		switch enc := req.Header.Get("Content-Encoding"); enc {
		case "", "identity":
		case "gzip":
			gz, err := gzip.NewReader(body)
			if err != nil {
				fail(http.StatusBadRequest, codes.InvalidArgument, "malformed gzip body")
				return
			}
			defer gz.Close()
			body = gz
		default:
			fail(http.StatusUnsupportedMediaType, codes.InvalidArgument, "content encoding must be gzip or identity")
			return
		}
		// A small gzip body can expand a thousandfold, so the limit has to
		// apply to the decompressed stream too.
		data, err := io.ReadAll(io.LimitReader(body, r.MaxBytes+1))
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) || int64(len(data)) > r.MaxBytes {
			fail(http.StatusRequestEntityTooLarge, codes.InvalidArgument, "request body too large")
			return
		}
		if err != nil {
			fail(http.StatusBadRequest, codes.InvalidArgument, "could not read the request body")
			return
		}
		msg := newReq()
		if _, err := otlp.Unmarshal(req.Header.Get("Content-Type"), data, msg); err != nil {
			code := http.StatusBadRequest
			if errors.Is(err, otlp.ErrContentType) {
				code = http.StatusUnsupportedMediaType
			}
			fail(code, codes.InvalidArgument, err.Error())
			return
		}
		resp, err := r.accept(msg)
		if err != nil {
			w.Header().Set("Retry-After", "1")
			fail(http.StatusTooManyRequests, codes.ResourceExhausted, err.Error())
			return
		}
		reply(http.StatusOK, resp)
	})
}

func keyFrom(authorization, apiKey string) string {
	if apiKey != "" {
		return apiKey
	}
	if scheme, key, ok := strings.Cut(authorization, " "); ok && strings.EqualFold(scheme, "Bearer") {
		return strings.TrimSpace(key)
	}
	return ""
}

// GRPC returns a server with the three OTLP services.
func (r *Receiver) GRPC() *grpc.Server {
	auth := func(ctx context.Context, req any, info *grpc.UnaryServerInfo, next grpc.UnaryHandler) (any, error) {
		signal := map[string]string{"/opentelemetry.proto.collector.trace.v1.TraceService/Export": "traces",
			"/opentelemetry.proto.collector.metrics.v1.MetricsService/Export": "metrics"}[info.FullMethod]
		if signal == "" {
			signal = "logs"
		}
		first := func(k string) string {
			if v := metadata.ValueFromIncomingContext(ctx, k); len(v) > 0 {
				return v[0]
			}
			return ""
		}
		var resp any
		err := status.Error(codes.Unauthenticated, "missing or invalid ingest key")
		if r.Auth(keyFrom(first("authorization"), first("x-api-key"))) {
			resp, err = next(ctx, req)
		}
		r.Metrics.Requests.WithLabelValues("grpc", signal, status.Code(err).String()).Inc()
		return resp, err
	}
	s := grpc.NewServer(grpc.MaxRecvMsgSize(int(r.MaxBytes)), grpc.UnaryInterceptor(auth))
	coltrace.RegisterTraceServiceServer(s, traceSvc{r: r})
	colmetrics.RegisterMetricsServiceServer(s, metricSvc{r: r})
	collogs.RegisterLogsServiceServer(s, logSvc{r: r})
	return s
}

func export[T proto.Message](r *Receiver, req proto.Message) (T, error) {
	resp, err := r.accept(req)
	if err != nil {
		var zero T
		return zero, status.Error(codes.Unavailable, err.Error())
	}
	return resp.(T), nil
}

type traceSvc struct {
	coltrace.UnimplementedTraceServiceServer
	r *Receiver
}

func (s traceSvc) Export(_ context.Context, q *coltrace.ExportTraceServiceRequest) (*coltrace.ExportTraceServiceResponse, error) {
	return export[*coltrace.ExportTraceServiceResponse](s.r, q)
}

type metricSvc struct {
	colmetrics.UnimplementedMetricsServiceServer
	r *Receiver
}

func (s metricSvc) Export(_ context.Context, q *colmetrics.ExportMetricsServiceRequest) (*colmetrics.ExportMetricsServiceResponse, error) {
	return export[*colmetrics.ExportMetricsServiceResponse](s.r, q)
}

type logSvc struct {
	collogs.UnimplementedLogsServiceServer
	r *Receiver
}

func (s logSvc) Export(_ context.Context, q *collogs.ExportLogsServiceRequest) (*collogs.ExportLogsServiceResponse, error) {
	return export[*collogs.ExportLogsServiceResponse](s.r, q)
}

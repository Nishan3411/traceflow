package ingest

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"

	"github.com/Nishan3411/traceflow/internal/store"
	"github.com/Nishan3411/traceflow/internal/telemetry"
)

// gated is a store whose writes wait until the gate opens.
type gated struct {
	store.Store
	gate    chan struct{}
	started chan struct{}
	spans   int
	fail    int // writes to refuse first
}

func (g *gated) Write(_ context.Context, b *store.Batch) (store.Written, error) {
	select {
	case g.started <- struct{}{}:
	default:
	}
	<-g.gate
	if g.fail > 0 {
		g.fail--
		return store.Written{}, errors.New("disk is busy")
	}
	g.spans += len(b.Spans)
	return store.Written{Spans: len(b.Spans)}, nil
}

func request(n int, first byte) *coltrace.ExportTraceServiceRequest {
	now := uint64(time.Now().UnixNano())
	sc := &tracepb.ScopeSpans{}
	for i := range n {
		sc.Spans = append(sc.Spans, &tracepb.Span{TraceId: bytes.Repeat([]byte{first}, 16), SpanId: bytes.Repeat([]byte{byte(i + 1)}, 8),
			Name: "x", StartTimeUnixNano: now, EndTimeUnixNano: now + 1000})
	}
	return &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{ScopeSpans: []*tracepb.ScopeSpans{sc}}}}
}

// While the disk stalls, exporters must be told to retry rather than have their
// data accepted into ever more memory, and nothing accepted may be lost.
func TestBackpressure(t *testing.T) {
	st := &gated{gate: make(chan struct{}), started: make(chan struct{}, 1), fail: 1}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	m := telemetry.New()
	pipe := New(st, m, log, Options{QueueRecords: 30, BatchRecords: 10, FlushInterval: time.Millisecond}, nil)
	r := &Receiver{Pipe: pipe, Metrics: m, MaxBytes: 1 << 20, Auth: func(k string) bool { return k == "key" }}
	mux := http.NewServeMux()
	r.Register(mux)
	web := httptest.NewServer(mux)
	defer web.Close()
	send := func(n int, first byte) *http.Response {
		t.Helper()
		body, _ := proto.Marshal(request(n, first))
		req, _ := http.NewRequest("POST", web.URL+"/v1/traces", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/x-protobuf")
		req.Header.Set("Authorization", "Bearer key")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp
	}

	for i := range 3 {
		if resp := send(10, byte(i+1)); resp.StatusCode != 200 {
			t.Fatalf("request %d: %s", i, resp.Status)
		}
	}
	<-st.started
	if resp := send(1, 9); resp.StatusCode != http.StatusTooManyRequests || resp.Header.Get("Retry-After") == "" {
		t.Errorf("full queue answered %s, Retry-After %q", resp.Status, resp.Header.Get("Retry-After"))
	}
	if n := pipe.Waiting(); n != 30 {
		t.Errorf("%d records waiting after a refusal, want 30", n)
	}

	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	g := r.GRPC()
	go g.Serve(l)
	defer g.Stop()
	conn, err := grpc.NewClient(l.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	ctx := metadata.AppendToOutgoingContext(t.Context(), "authorization", "Bearer key")
	if _, err := coltrace.NewTraceServiceClient(conn).Export(ctx, request(1, 9)); status.Code(err) != codes.Unavailable {
		t.Errorf("gRPC with a full queue: %v, want Unavailable", err)
	}

	close(st.gate)
	for end := time.Now().Add(5 * time.Second); pipe.Waiting() > 0 && time.Now().Before(end); {
		time.Sleep(time.Millisecond)
	}
	if resp := send(5, 9); resp.StatusCode != 200 {
		t.Errorf("after the stall: %s", resp.Status)
	}
	pipe.Close()
	if st.spans != 35 {
		t.Errorf("%d spans written, want all 35 that were accepted", st.spans)
	}
	if err := pipe.Submit(&store.Batch{}); err != nil {
		t.Errorf("empty batch: %v", err)
	}
	if resp := send(1, 9); resp.StatusCode != http.StatusTooManyRequests {
		t.Errorf("a closed pipeline answered %s", resp.Status)
	}
}

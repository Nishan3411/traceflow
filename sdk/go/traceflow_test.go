package traceflow

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	_ "modernc.org/sqlite"
)

func recorder(t *testing.T) *tracetest.InMemoryExporter {
	t.Helper()
	ex := tracetest.NewInMemoryExporter()
	otel.SetTracerProvider(sdktrace.NewTracerProvider(sdktrace.WithSyncer(ex)))
	otel.SetTextMapPropagator(propagation.TraceContext{})
	return ex
}

func attr(s tracetest.SpanStub, k string) string {
	for _, kv := range s.Attributes {
		if string(kv.Key) == k {
			return kv.Value.Emit()
		}
	}
	return ""
}

func find(t *testing.T, ex *tracetest.InMemoryExporter, name string) tracetest.SpanStub {
	t.Helper()
	for _, s := range ex.GetSpans() {
		if s.Name == name {
			return s
		}
	}
	t.Fatalf("no span %q in %v", name, ex.GetSpans())
	return tracetest.SpanStub{}
}

func TestHTTPServerAndClientShareATrace(t *testing.T) {
	ex := recorder(t)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /orders/{id}", func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("id") == "13" {
			CaptureError(r.Context(), fmt.Errorf("load order: %w", &http.ProtocolError{ErrorString: "bad"}))
			w.WriteHeader(502)
		}
	})
	srv := httptest.NewServer(Middleware(mux))
	defer srv.Close()
	resp, err := Client(nil).Get(srv.URL + "/orders/13?token=secret")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	in := find(t, ex, "GET /orders/{id}")
	out := find(t, ex, "GET /orders/13")
	if in.Parent.SpanID() != out.SpanContext.SpanID() || in.SpanContext.TraceID() != out.SpanContext.TraceID() {
		t.Fatal("the server span must be a child of the client span")
	}
	if attr(in, "http.route") != "/orders/{id}" || attr(in, "http.response.status_code") != "502" || in.Status.Code != codes.Error {
		t.Fatalf("%+v", in)
	}
	if strings.Contains(attr(out, "url.full"), "secret") {
		t.Fatal("the query string must not be recorded")
	}
	if len(in.Events) != 1 {
		t.Fatalf("%+v", in.Events)
	}
	ev := map[string]string{}
	for _, kv := range in.Events[0].Attributes {
		ev[string(kv.Key)] = kv.Value.Emit()
	}
	if ev["exception.type"] != "*http.ProtocolError" || !strings.Contains(ev["exception.stacktrace"], "traceflow_test.go") {
		t.Fatalf("%v", ev)
	}
}

func TestPanicIsRecordedAndPropagates(t *testing.T) {
	ex := recorder(t)
	h := Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("boom") }))
	func() {
		defer func() {
			if recover() != "boom" {
				t.Error("the panic must reach the server")
			}
		}()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/x", nil))
	}()
	if s := find(t, ex, "GET"); s.Status.Code != codes.Error || len(s.Events) != 1 {
		t.Fatalf("%+v", s)
	}
}

func TestDatabaseTracing(t *testing.T) {
	ex := recorder(t)
	db, err := OpenDB("sqlite", filepath.Join(t.TempDir(), "x.db"), "sqlite", "shop")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("CREATE TABLE t (a INT)"); err != nil { // no active span: not traced
		t.Fatal(err)
	}
	ctx, span := Span(context.Background(), "job", attribute.Int("n", 1))
	if _, err := db.ExecContext(ctx, "INSERT INTO t VALUES (?)", 41); err != nil {
		t.Fatal(err)
	}
	st, err := db.PrepareContext(ctx, "SELECT a FROM t WHERE a = ?")
	if err != nil {
		t.Fatal(err)
	}
	var a int
	if err := st.QueryRowContext(ctx, 41).Scan(&a); err != nil || a != 41 {
		t.Fatal(a, err)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO nope VALUES (1)"); err == nil {
		t.Fatal("expected an error")
	}
	tx.Rollback()
	span.End()
	var texts []string
	for _, s := range ex.GetSpans() {
		if s.Name == "sql.query" {
			texts = append(texts, attr(s, "db.query.text"))
			if attr(s, "db.system.name") != "sqlite" || attr(s, "db.namespace") != "shop" {
				t.Fatalf("%+v", s.Attributes)
			}
			if failed := strings.Contains(attr(s, "db.query.text"), "nope"); failed != (s.Status.Code == codes.Error) {
				t.Fatalf("%+v", s)
			}
			for _, kv := range s.Attributes {
				if strings.Contains(kv.Value.Emit(), "41") {
					t.Fatal("arguments must not be recorded")
				}
			}
		}
	}
	if len(texts) != 3 {
		t.Fatalf("%q", texts)
	}
}

func TestStartWithUnreachableServer(t *testing.T) {
	stop, err := Start(context.Background(), "x", WithEndpoint("http://127.0.0.1:1"), WithKey("k"))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := stop(ctx); err != nil && !errors.Is(err, context.Canceled) {
		t.Log("shutdown reported:", err) // allowed; it must only not hang
	}
}

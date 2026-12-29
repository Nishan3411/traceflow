package e2e

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	collogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	colmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	common "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	metricspb "go.opentelemetry.io/proto/otlp/metrics/v1"
	respb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"

	"github.com/Nishan3411/traceflow/internal/demo"
)

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

func resource(service string) *respb.Resource {
	return &respb.Resource{Attributes: []*common.KeyValue{{Key: "service.name", Value: &common.AnyValue{Value: &common.AnyValue_StringValue{StringValue: service}}}}}
}

func traceReq(service string, id byte) (*coltrace.ExportTraceServiceRequest, string) {
	tid := bytes.Repeat([]byte{id}, 16)
	end := time.Now()
	return &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{Resource: resource(service),
		ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{{TraceId: tid, SpanId: tid[:8], Name: "GET /" + service, Kind: tracepb.Span_SPAN_KIND_SERVER,
			StartTimeUnixNano: uint64(end.Add(-50 * time.Millisecond).UnixNano()), EndTimeUnixNano: uint64(end.UnixNano())}}}}}}}, hex.EncodeToString(tid)
}

func hasTrace(s *demo.Stack, id string) bool { return s.API("GET", "traces/"+id, nil, nil) == nil }

func TestOTLP(t *testing.T) {
	s := newStack(t, 7422, "TRACEFLOW_MAX_BODY_MB=1")
	url := s.URL() + "/v1/traces"
	ctx := context.Background()

	pb, id1 := traceReq("proto", 1)
	raw, _ := proto.Marshal(pb)
	if code, h, body := post(t, url, "application/x-protobuf", ingestKey, raw); code != 200 || h.Get("Content-Type") != "application/x-protobuf" || proto.Unmarshal(body, &coltrace.ExportTraceServiceResponse{}) != nil {
		t.Fatalf("protobuf: %d %s", code, body)
	}

	now := time.Now().UnixNano()
	id2 := "0af7651916cd43dd8448eb211c80319c"
	js := fmt.Sprintf(`{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"json"}}]},"scopeSpans":[{"spans":[
		{"traceId":"%s","spanId":"b7ad6b7169203331","name":"GET /json","kind":2,"startTimeUnixNano":"%d","endTimeUnixNano":"%d"}]}]}]}`, id2, now-5e7, now)
	if code, h, body := post(t, url, "application/json", ingestKey, []byte(js)); code != 200 || h.Get("Content-Type") != "application/json" || !json.Valid(body) {
		t.Fatalf("json: %d %s", code, body)
	}

	conn, err := grpc.NewClient("127.0.0.1:7423", grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	g, id3 := traceReq("grpc", 3)
	if _, err := coltrace.NewTraceServiceClient(conn).Export(ctx, g); status.Code(err) != codes.Unauthenticated {
		t.Errorf("gRPC without a key: %v", err)
	}
	authed := metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+ingestKey)
	if _, err := coltrace.NewTraceServiceClient(conn).Export(authed, g); err != nil {
		t.Fatal(err)
	}
	if _, err := colmetrics.NewMetricsServiceClient(conn).Export(authed, &colmetrics.ExportMetricsServiceRequest{ResourceMetrics: []*metricspb.ResourceMetrics{{Resource: resource("grpc"),
		ScopeMetrics: []*metricspb.ScopeMetrics{{Metrics: []*metricspb.Metric{{Name: "jobs.waiting", Data: &metricspb.Metric_Gauge{Gauge: &metricspb.Gauge{DataPoints: []*metricspb.NumberDataPoint{
			{TimeUnixNano: uint64(now), Value: &metricspb.NumberDataPoint_AsInt{AsInt: 7}}}}}}}}}}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := collogs.NewLogsServiceClient(conn).Export(authed, &collogs.ExportLogsServiceRequest{ResourceLogs: []*logspb.ResourceLogs{{Resource: resource("grpc"),
		ScopeLogs: []*logspb.ScopeLogs{{LogRecords: []*logspb.LogRecord{{TimeUnixNano: uint64(now), SeverityNumber: 9, Body: &common.AnyValue{Value: &common.AnyValue_StringValue{StringValue: "hello from grpc"}}}}}}}}}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{id1, id2, id3} {
		eventually(t, 5*time.Second, "trace "+id, func() bool { return hasTrace(s, id) })
	}
	if v := get[struct {
		Series []struct{ Points []struct{ Last float64 } }
	}](t, s, "metrics/query?name=jobs.waiting").Series; len(v) != 1 || v[0].Points[0].Last != 7 {
		t.Errorf("metric = %+v", v)
	}
	if v := get[struct{ Logs []struct{ Body string } }](t, s, "logs?service=grpc&q=hello").Logs; len(v) != 1 {
		t.Errorf("logs = %+v", v)
	}

	// A retried export must not be counted twice.
	post(t, url, "application/x-protobuf", ingestKey, raw)
	time.Sleep(time.Second)
	for _, x := range get[struct {
		Services []struct {
			Service string
			Count   int
		}
	}](t, s, "services").Services {
		if x.Service == "proto" && x.Count != 1 {
			t.Errorf("a retried span was counted %d times", x.Count)
		}
	}

	var bomb bytes.Buffer
	z := gzip.NewWriter(&bomb)
	z.Write(make([]byte, 64<<20))
	z.Close()
	for _, c := range []struct {
		name, ct, key, enc string
		body               []byte
		want               int
	}{
		{"no key", "application/x-protobuf", "", "", raw, 401},
		{"wrong key", "application/x-protobuf", "tf_ingest_nope", "", raw, 401},
		{"garbage protobuf", "application/x-protobuf", ingestKey, "", []byte{0xff, 0xff, 0xff}, 400},
		{"garbage JSON", "application/json", ingestKey, "", []byte(`{"resourceSpans":`), 400},
		{"unknown type", "text/plain", ingestKey, "", raw, 415},
		{"unknown encoding", "application/x-protobuf", ingestKey, "br", raw, 415},
		{"too large", "application/x-protobuf", ingestKey, "", make([]byte, 2<<20), 413},
		{"gzip bomb", "application/x-protobuf", ingestKey, "gzip", bomb.Bytes(), 413},
	} {
		req, _ := http.NewRequest("POST", url, bytes.NewReader(c.body))
		req.Header.Set("Content-Type", c.ct)
		if c.key != "" {
			req.Header.Set("Authorization", "Bearer "+c.key)
		}
		if c.enc != "" {
			req.Header.Set("Content-Encoding", c.enc)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		resp.Body.Close()
		if resp.StatusCode != c.want {
			t.Errorf("%s: %d, want %d", c.name, resp.StatusCode, c.want)
		}
	}
}

func TestAccessControl(t *testing.T) {
	s := newStack(t, 7424, "TRACEFLOW_METRICS_TOKEN=scrape-me", "TRACEFLOW_GRPC_ADDR=off")
	do := func(c *http.Client, method, path, body string, h map[string]string) int {
		t.Helper()
		req, _ := http.NewRequest(method, s.URL()+path, strings.NewReader(body))
		for k, v := range h {
			req.Header.Set(k, v)
		}
		resp, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		return resp.StatusCode
	}
	want := func(name string, got, code int) {
		t.Helper()
		if got != code {
			t.Errorf("%s: %d, want %d", name, got, code)
		}
	}
	anon := &http.Client{}
	for _, p := range []string{"me", "status", "overview", "services", "endpoints", "timeseries", "traces", "traces/" + strings.Repeat("1", 32), "map", "queries", "nplusone",
		"errors", "errors/x", "logs", "metrics", "metrics/query", "hosts", "rootcause", "alerts", "alerts/1", "rules", "keys", "users", "events"} {
		want("anonymous "+p, do(anon, "GET", "/api/v1/"+p, "", nil), 401)
	}
	want("anonymous rule", do(anon, "POST", "/api/v1/rules", "{}", nil), 401)
	want("metrics without token", do(anon, "GET", "/metrics", "", nil), 401)
	want("metrics with token", do(anon, "GET", "/metrics", "", map[string]string{"Authorization": "Bearer scrape-me"}), 200)
	want("healthz", do(anon, "GET", "/healthz", "", nil), 200)

	var key struct{ Secret string }
	if err := s.API("POST", "keys", map[string]string{"name": "grafana", "scope": "read"}, &key); err != nil {
		t.Fatal(err)
	}
	read := map[string]string{"Authorization": "Bearer " + key.Secret}
	want("read key reads", do(anon, "GET", "/api/v1/services", "", read), 200)
	want("read key cannot administer", do(anon, "POST", "/api/v1/rules", "{}", read), 403)
	want("read key cannot list users", do(anon, "GET", "/api/v1/users", "", read), 403)
	want("read key cannot ingest", do(anon, "POST", "/v1/traces", "", read), 401)
	want("ingest key cannot read", do(anon, "GET", "/api/v1/services", "", map[string]string{"Authorization": "Bearer " + ingestKey}), 401)

	want("cross-site write", do(s.Client, "POST", "/api/v1/keys", `{"name":"x","scope":"read"}`, map[string]string{"Origin": "https://evil.example"}), 403)
	want("cross-site write, fetch metadata", do(s.Client, "POST", "/api/v1/keys", `{"name":"x","scope":"read"}`, map[string]string{"Sec-Fetch-Site": "cross-site"}), 403)
	want("bad range", do(s.Client, "GET", "/api/v1/services?range=banana", "", nil), 400)
	want("huge range", do(s.Client, "GET", "/api/v1/services?range=99999d", "", nil), 400)
	want("bad trace id", do(s.Client, "GET", "/api/v1/traces/zz", "", nil), 400)
	want("unknown trace", do(s.Client, "GET", "/api/v1/traces/"+strings.Repeat("9", 32), "", nil), 404)
	want("invalid rule", do(s.Client, "POST", "/api/v1/rules", `{"name":"x","kind":"nonsense"}`, nil), 400)
	want("path traversal", do(s.Client, "GET", "/..%2f..%2fcontrol.db", "", nil), 404)

	// A deleted user must lose access at once, including a session in use.
	guest := `{"user":"guest","password":"a long guest password","role":"viewer"}`
	want("create user", do(s.Client, "POST", "/api/v1/users", strings.Replace(guest, `"user"`, `"name"`, 1), nil), 200)
	type user struct {
		ID   int64
		Name string
	}
	ids := map[string]int64{}
	for _, u := range get[struct{ Users []user }](t, s, "users").Users {
		ids[u.Name] = u.ID
	}
	jar, _ := cookiejar.New(nil)
	viewer := &http.Client{Jar: jar}
	want("viewer signs in", do(viewer, "POST", "/api/v1/login", guest, nil), 200)
	want("viewer reads", do(viewer, "GET", "/api/v1/services", "", nil), 200)
	want("viewer cannot delete users", do(viewer, "DELETE", fmt.Sprintf("/api/v1/users/%d", ids["admin"]), "", nil), 403)
	want("anonymous cannot delete users", do(anon, "DELETE", fmt.Sprintf("/api/v1/users/%d", ids["guest"]), "", nil), 401)
	want("admin cannot delete itself", do(s.Client, "DELETE", fmt.Sprintf("/api/v1/users/%d", ids["admin"]), "", nil), 400)
	want("delete user", do(s.Client, "DELETE", fmt.Sprintf("/api/v1/users/%d", ids["guest"]), "", nil), 200)
	want("session of a deleted user", do(viewer, "GET", "/api/v1/services", "", nil), 401)
	want("sign-in of a deleted user", do(anon, "POST", "/api/v1/login", guest, nil), 401)

	want("logout", do(s.Client, "POST", "/api/v1/logout", "", nil), 200)
	want("after logout", do(s.Client, "GET", "/api/v1/me", "", nil), 401)
	// Ten failures are allowed; the deleted user above was the first.
	for i := range 9 {
		want(fmt.Sprintf("wrong password %d", i), do(anon, "POST", "/api/v1/login", `{"user":"admin","password":"wrong"}`, nil), 401)
	}
	want("guessing is blocked, even with the right password", do(anon, "POST", "/api/v1/login", `{"user":"admin","password":"`+password+`"}`, nil), 429)
}

func command(t *testing.T, s *demo.Stack, dataDir, stdin string, args ...string) (string, error) {
	t.Helper()
	c := exec.Command(filepath.Join(binDir, "traceflow"), args...)
	c.Env = []string{"TRACEFLOW_DATA_DIR=" + dataDir, fmt.Sprintf("TRACEFLOW_ADDR=127.0.0.1:%d", s.Port)}
	c.Stdin = strings.NewReader(stdin)
	out, err := c.CombinedOutput()
	return string(out), err
}

// TestRestart checks that a SIGTERM loses nothing that was acknowledged, that
// state survives, and that a backup taken while running can be restored.
func TestRestart(t *testing.T) {
	s := newStack(t, 7426)
	ctx := context.Background()
	const exports, spans = 40, 250
	for i := range exports {
		q, _ := traceReq("durable", byte(i+1))
		sp := q.ResourceSpans[0].ScopeSpans[0]
		for j := 1; j < spans; j++ {
			c := proto.Clone(sp.Spans[0]).(*tracepb.Span)
			c.Kind, c.ParentSpanId, c.SpanId = tracepb.Span_SPAN_KIND_INTERNAL, sp.Spans[0].SpanId, []byte{byte(i + 1), byte(j >> 8), byte(j), 1, 1, 1, 1, 1}
			sp.Spans = append(sp.Spans, c)
		}
		raw, _ := proto.Marshal(q)
		if code, _, b := post(t, s.URL()+"/v1/traces", "application/x-protobuf", ingestKey, raw); code != 200 {
			t.Fatalf("export %d: %d %s", i, code, b)
		}
	}
	if err := s.API("POST", "rules", map[string]any{"name": "kept", "enabled": true, "kind": "threshold", "metric": "error_rate", "compare": ">", "threshold": .5, "window_s": 60, "severity": "info"}, nil); err != nil {
		t.Fatal(err)
	}
	// Stop right after the last acknowledgement, while data is still queued.
	if err := s.StopServer(); err != nil {
		t.Fatalf("SIGTERM: %v", err)
	}
	if err := s.StartServer(ctx); err != nil {
		t.Fatal(err)
	}
	type stats struct {
		Stats struct{ Spans, Traces int }
	}
	check := func(when string) {
		t.Helper()
		if v := get[stats](t, s, "status").Stats; v.Spans != exports*spans || v.Traces != exports {
			t.Errorf("%s: %d spans in %d traces, want %d in %d", when, v.Spans, v.Traces, exports*spans, exports)
		}
		b := get[json.RawMessage](t, s, "rules")
		if !strings.Contains(string(b), `"kept"`) {
			t.Errorf("%s: the rule is gone", when)
		}
	}
	check("after restart")

	data := filepath.Join(s.Dir, "traceflow")
	if out, err := command(t, s, data, "", "healthcheck"); err != nil {
		t.Errorf("healthcheck: %v %s", err, out)
	}
	backup := filepath.Join(t.TempDir(), "backup")
	if out, err := command(t, s, data, "", "backup", backup); err != nil {
		t.Fatalf("backup: %v %s", err, out)
	}
	if out, err := command(t, s, data, "a viewer password\n", "user", "vera", "viewer"); err != nil {
		t.Fatalf("user: %v %s", err, out)
	}
	resp, err := http.Post(s.URL()+"/api/v1/login", "application/json", strings.NewReader(`{"user":"vera","password":"a viewer password"}`))
	if err != nil || resp.StatusCode != 200 {
		t.Errorf("new user cannot sign in: %v %v", err, resp)
	}
	resp.Body.Close()

	if err := s.StopServer(); err != nil {
		t.Fatal(err)
	}
	if out, err := command(t, s, data, "", "healthcheck"); err == nil {
		t.Errorf("healthcheck passed with the server down: %s", out)
	}
	// Disaster: the data directory is lost. Restore is copying the files back.
	if err := os.RemoveAll(data); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(backup, data); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"control.db", "telemetry.db"} {
		if st, err := os.Stat(filepath.Join(data, f)); err != nil || st.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v %v", f, err, st)
		}
	}
	if err := s.StartServer(ctx); err != nil {
		t.Fatal(err)
	}
	check("after restore")
}

func TestAgent(t *testing.T) {
	s := newStack(t, 7428, "TRACEFLOW_HOST_INTERVAL=1h")
	c := exec.Command(filepath.Join(binDir, "traceflow"), "agent")
	c.Env = []string{"OTEL_EXPORTER_OTLP_ENDPOINT=" + s.URL(), "TRACEFLOW_INGEST_KEY=" + ingestKey, "TRACEFLOW_HOST_NAME=other-machine", "TRACEFLOW_HOST_INTERVAL=1s"}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		c.Process.Signal(os.Interrupt)
		if err := c.Wait(); err != nil {
			t.Errorf("agent exit: %v", err)
		}
	}()
	eventually(t, 10*time.Second, "CPU of the other machine", func() bool {
		return strings.Contains(string(get[json.RawMessage](t, s, "hosts?range=1m")), "other-machine")
	})
}

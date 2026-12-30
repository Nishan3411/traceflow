package otlp

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	collogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	colmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	common "go.opentelemetry.io/proto/otlp/common/v1"
	"google.golang.org/protobuf/proto"

	"github.com/Nishan3411/traceflow/internal/model"
)

var now = time.Unix(1_800_000_000, 0)

// The example from the OTLP specification, extended with a hostile attribute.
const traceJSON = `{"resourceSpans":[{"resource":{"attributes":[
 {"key":"service.name","value":{"stringValue":"orders"}},{"key":"host.name","value":{"stringValue":"h1"}}]},
 "scopeSpans":[{"scope":{"name":"s"},"spans":[
 {"traceId":"5B8EFFF798038103D269B633813FC60C","spanId":"EEE19B7EC3C1B174","parentSpanId":"EEE19B7EC3C1B173",
  "name":"whatever","startTimeUnixNano":"1544712660000000000","endTimeUnixNano":"1544712661000000000","kind":2,
  "attributes":[{"key":"traceId","value":{"stringValue":"abcd"}},
   {"key":"http.request.method","value":{"stringValue":"GET"}},{"key":"http.route","value":{"stringValue":"/orders/{id}"}},
   {"key":"http.response.status_code","value":{"intValue":"503"}},
   {"key":"http.request.header.authorization","value":{"stringValue":"Bearer hunter2"}}],
  "futureField":{"x":1}}]}]}]}`

func TestJSONTrace(t *testing.T) {
	var req coltrace.ExportTraceServiceRequest
	mt, err := Unmarshal("application/json; charset=utf-8", []byte(traceJSON), &req)
	if err != nil || mt != ContentJSON {
		t.Fatal(mt, err)
	}
	spans, rej := Spans(&req, now)
	if len(spans) != 1 || rej.Count != 0 {
		t.Fatalf("%d spans, %+v", len(spans), rej)
	}
	s := spans[0]
	if s.TraceID.String() != "5b8efff798038103d269b633813fc60c" || s.ParentID.String() != "eee19b7ec3c1b173" {
		t.Fatalf("ids: %s %s", s.TraceID, s.ParentID)
	}
	if s.Service != "orders" || s.Host != "h1" || s.Op != "GET /orders/{id}" || s.Kind != model.KindServer || s.DurationNS != 1e9 {
		t.Fatalf("%+v", s)
	}
	if !s.Error {
		t.Error("a 5xx server span is an error even without a span status")
	}
	if s.Attrs["traceId"] != "abcd" {
		t.Error("a user attribute named traceId must be left alone")
	}
	if s.Attrs["http.request.header.authorization"] != "[redacted]" {
		t.Error("authorization header must be redacted")
	}
	// The same message in protobuf form gives the same result.
	b, _ := proto.Marshal(&req)
	var again coltrace.ExportTraceServiceRequest
	if _, err := Unmarshal(ContentProtobuf, b, &again); err != nil || !proto.Equal(&req, &again) {
		t.Fatal("protobuf round trip", err)
	}
}

func TestBadInput(t *testing.T) {
	var req coltrace.ExportTraceServiceRequest
	if _, err := Unmarshal("text/plain", nil, &req); err != ErrContentType {
		t.Fatal(err)
	}
	for _, body := range []string{"{", `{"resourceSpans":"x"}`, `{"a":"unterminated`} {
		if _, err := Unmarshal(ContentJSON, []byte(body), &req); err == nil {
			t.Errorf("%q accepted", body)
		}
	}
	bad := strings.Replace(traceJSON, "5B8EFFF798038103D269B633813FC60C", "5B8E", 1)
	req.Reset()
	if _, err := Unmarshal(ContentJSON, []byte(bad), &req); err != nil {
		t.Fatal(err)
	}
	if spans, rej := Spans(&req, now); len(spans) != 0 || rej.Count != 1 {
		t.Fatalf("a short trace id must be rejected, got %+v", rej)
	}
}

func TestDatabaseSpans(t *testing.T) {
	for _, c := range []struct{ system, attr, stmt, op, normal string }{
		{"postgresql", "db.query.text", "SELECT * FROM users WHERE ssn = '123-45'", "SELECT users", "SELECT * FROM users WHERE ssn = ?"},
		{"redis", "db.statement", "SET session:99 supersecret", "SET", "SET"},
		{"mongodb", "db.statement", `{"find":"users","filter":{"name":"supersecret"}}`, "q", "q"},
	} {
		s := &model.Span{Name: "q", Kind: model.KindClient, Attrs: map[string]any{"db.system": c.system, c.attr: c.stmt}}
		derive(s)
		if s.Op != c.op || s.DBStatement != c.normal || s.Attrs[c.attr] != c.normal {
			t.Errorf("%s: op=%q stmt=%q attr=%q", c.system, s.Op, s.DBStatement, s.Attrs[c.attr])
		}
	}
}

// Instrumentation that forgets to name the database must not bypass masking.
func TestStatementWithoutSystem(t *testing.T) {
	for _, c := range []struct{ name, attr, stmt, system, op, normal string }{
		{"query", "db.query.text", "SELECT * FROM users WHERE email='a@b.example'", "other_sql", "SELECT users", "SELECT * FROM users WHERE email = ?"},
		{"query", "db.statement", "/* app */ update users set pin = 4711", "other_sql", "UPDATE users", "UPDATE users SET pin = ?"},
		{"SET session:99 supersecret", "db.statement", "SET session:99 supersecret", "unknown", "SET", "SET"},
		{"query", "db.statement", `{"find":"users","filter":{"name":"supersecret"}}`, "unknown", "query", "query"},
	} {
		s := &model.Span{Name: c.name, Kind: model.KindClient, Attrs: map[string]any{c.attr: c.stmt}}
		derive(s)
		if s.DBSystem != c.system || s.Op != c.op || !strings.EqualFold(s.DBStatement, c.normal) || s.Attrs[c.attr] != s.DBStatement {
			t.Errorf("%q: system=%q op=%q stmt=%q attr=%q", c.stmt, s.DBSystem, s.Op, s.DBStatement, s.Attrs[c.attr])
		}
		if all := fmt.Sprint(s); strings.Contains(all, "supersecret") || strings.Contains(all, "a@b.example") || strings.Contains(all, "4711") {
			t.Errorf("a value survived: %s", all)
		}
	}
}

// Logs, events and query parameters carry the same values as the statement.
func TestStatementValuesOutsideSpans(t *testing.T) {
	kv := func(k, v string) *common.KeyValue {
		return &common.KeyValue{Key: k, Value: &common.AnyValue{Value: &common.AnyValue_StringValue{StringValue: v}}}
	}
	m := attrs([]*common.KeyValue{
		kv("db.query.text", "SELECT 1 FROM t WHERE a = 'supersecret'"), kv("db.statement", "GET supersecret"),
		kv("db.query.parameter.0", "supersecret"), kv("db.operation.parameter.name", "supersecret"),
	})
	if strings.Contains(fmt.Sprint(m), "supersecret") {
		t.Errorf("a value survived: %v", m)
	}
}

func TestMaskPathAndURL(t *testing.T) {
	for in, want := range map[string]string{
		"GET /users/42/orders":                    "GET /users/{id}/orders",
		"GET /v1/items?token=ab":                  "GET /v1/items",
		"/f/7f1c2d3e-0000-4000-8000-1234567890ab": "/f/{id}",
		"process order":                           "process order",
	} {
		if got := maskPath(in); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
	if got := scrub("url.full", "https://u:p@h.io/a?key=1"); got != "https://h.io/a" {
		t.Errorf("url: %v", got)
	}
}

func TestMetricsJSON(t *testing.T) {
	body := `{"resourceMetrics":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"a"}}]},"scopeMetrics":[{"metrics":[
	{"name":"g","gauge":{"dataPoints":[{"timeUnixNano":"1700000000000000000","asDouble":1.5}]}},
	{"name":"c","sum":{"aggregationTemporality":2,"isMonotonic":true,"dataPoints":[{"startTimeUnixNano":"1","timeUnixNano":"1700000000000000000","asInt":"7"}]}},
	{"name":"h","histogram":{"aggregationTemporality":1,"dataPoints":[{"timeUnixNano":"1700000000000000000","count":"3","sum":40,"bucketCounts":["1","1","1"],"explicitBounds":[10,20],"max":30}]}},
	{"name":"e","exponentialHistogram":{"aggregationTemporality":1,"dataPoints":[{"timeUnixNano":"1700000000000000000","count":"2","sum":3,"scale":0,"zeroCount":"1","positive":{"offset":1,"bucketCounts":["1"]}}]}},
	{"name":"s","summary":{"dataPoints":[{"timeUnixNano":"1"}]}}]}]}]}`
	var req colmetrics.ExportMetricsServiceRequest
	if _, err := Unmarshal(ContentJSON, []byte(body), &req); err != nil {
		t.Fatal(err)
	}
	ps, rej := Metrics(&req, now)
	if len(ps) != 4 || rej.Count != 1 {
		t.Fatalf("%d points, %+v", len(ps), rej)
	}
	if ps[0].Value != 1.5 || !ps[1].Cumulative || ps[1].Value != 7 {
		t.Fatalf("%+v %+v", ps[0], ps[1])
	}
	if v := ps[2].Values; v[0] != 5 || v[1] != 15 || v[2] != 25 {
		t.Fatalf("midpoints %v", v)
	}
	if v := ps[3].Values; len(v) != 2 || math.Abs(v[1]-math.Sqrt(8)) > 1e-9 { // bucket (2,4]
		t.Fatalf("exponential %v", v)
	}
}

func TestLogsJSON(t *testing.T) {
	body := `{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"timeUnixNano":"1700000000000000000","severityNumber":17,
	"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","body":{"kvlistValue":{"values":[{"key":"password","value":{"stringValue":"x"}}]}}}]}]}]}`
	var req collogs.ExportLogsServiceRequest
	if _, err := Unmarshal(ContentJSON, []byte(body), &req); err != nil {
		t.Fatal(err)
	}
	ls, _ := Logs(&req, now)
	if len(ls) != 1 || ls[0].SevText != "ERROR" || ls[0].Service != unknownName || ls[0].TraceID.IsZero() {
		t.Fatalf("%+v", ls[0])
	}
	if ls[0].Body != `{"password":"[redacted]"}` {
		t.Fatalf("body %s", ls[0].Body)
	}
}

func FuzzHexIDs(f *testing.F) {
	f.Add([]byte(traceJSON))
	f.Fuzz(func(t *testing.T, b []byte) {
		if out := hexIDsToBase64(b); json.Valid(b) && !json.Valid(out) {
			t.Fatalf("made valid JSON invalid: %q -> %q", b, out)
		}
	})
}

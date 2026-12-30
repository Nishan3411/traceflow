package otlp

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	collogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	colmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	common "go.opentelemetry.io/proto/otlp/common/v1"
	metricspb "go.opentelemetry.io/proto/otlp/metrics/v1"
	respb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"

	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/sqlnorm"
)

const (
	maxAttrs    = 128
	maxValue    = 4 << 10
	maxStack    = 32 << 10
	maxName     = 256
	maxEvents   = 128
	maxFuture   = time.Hour // a wildly wrong clock would create rollups nobody can see
	unknownName = "unknown_service"
)

// Rejected counts the records of a request that were refused. OTLP reports
// them to the client as a partial success.
type Rejected struct {
	Count  int64
	Reason string
}

func (r *Rejected) add(reason string) {
	r.Count++
	if r.Reason == "" {
		r.Reason = reason
	}
}

func Spans(req *coltrace.ExportTraceServiceRequest, now time.Time) ([]*model.Span, Rejected) {
	var out []*model.Span
	var rej Rejected
	limit := now.Add(maxFuture).UnixNano()
	for _, rs := range req.ResourceSpans {
		res, service, host := resource(rs.Resource)
		for _, ss := range rs.ScopeSpans {
			for _, p := range ss.Spans {
				switch {
				case len(p.TraceId) != 16 || len(p.SpanId) != 8:
					rej.add("invalid trace or span id")
					continue
				case p.StartTimeUnixNano == 0 || p.StartTimeUnixNano > uint64(limit):
					rej.add("start time missing or more than one hour in the future")
					continue
				}
				s := span(p)
				if s.TraceID.IsZero() || s.SpanID.IsZero() {
					rej.add("all-zero trace or span id")
					continue
				}
				s.Resource, s.Service, s.Host = res, service, host
				out = append(out, s)
			}
		}
	}
	return out, rej
}

func span(p *tracepb.Span) *model.Span {
	s := &model.Span{
		Name:    clip(p.Name, maxName),
		StartNS: int64(p.StartTimeUnixNano),
		Attrs:   scrubbed(p.Attributes), // derive needs the statement and masks it
	}
	copy(s.TraceID[:], p.TraceId)
	copy(s.SpanID[:], p.SpanId)
	if len(p.ParentSpanId) == 8 {
		copy(s.ParentID[:], p.ParentSpanId)
	}
	if p.EndTimeUnixNano > p.StartTimeUnixNano && p.EndTimeUnixNano <= math.MaxInt64 {
		s.DurationNS = int64(p.EndTimeUnixNano - p.StartTimeUnixNano)
	}
	if p.Kind >= 0 && p.Kind <= tracepb.Span_SPAN_KIND_CONSUMER {
		s.Kind = model.SpanKind(p.Kind)
	}
	if p.Status != nil {
		s.Error = p.Status.Code == tracepb.Status_STATUS_CODE_ERROR
		s.StatusMsg = clip(p.Status.Message, 1024)
	}
	for _, e := range p.Events[:min(len(p.Events), maxEvents)] {
		s.Events = append(s.Events, model.Event{TimeNS: int64(e.TimeUnixNano), Name: clip(e.Name, maxName), Attrs: attrs(e.Attributes)})
	}
	for _, l := range p.Links[:min(len(p.Links), maxEvents)] {
		if len(l.TraceId) == 16 && len(l.SpanId) == 8 {
			s.Links = append(s.Links, model.Link{TraceID: model.TraceID(l.TraceId), SpanID: model.SpanID(l.SpanId)})
		}
	}
	derive(s)
	return s
}

// derive fills the low-cardinality fields from semantic conventions. Both the
// stable attribute names and their predecessors are recognised, because SDKs
// in the field emit both.
func derive(s *model.Span) {
	str := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := s.Attrs[k]; ok {
				if t := fmt.Sprint(v); t != "" {
					return t
				}
			}
		}
		return ""
	}
	s.Op = s.Name
	s.Peer = str("server.address", "net.peer.name", "peer.service", "net.peer.ip")

	raw := str(statementKeys...)
	if s.DBSystem = str("db.system.name", "db.system"); s.DBSystem == "" && raw != "" {
		// The system is a required attribute, but some instrumentation omits it.
		// The statement still has to be masked.
		s.DBSystem = guessSystem(raw)
	}
	if s.DBSystem != "" {
		op, coll := str("db.operation.name", "db.operation"), str("db.collection.name", "db.sql.table", "db.mongodb.collection")
		var n sqlnorm.Result
		if raw != "" && isSQL(s.DBSystem) {
			n = sqlnorm.Normalize(raw)
		} else {
			// Redis or Mongo commands embed values with no reliable grammar, so
			// only the operation is kept.
			if op == "" {
				if op, _, _ = strings.Cut(strings.TrimSpace(raw), " "); !shortWord.MatchString(op) {
					op = ""
				}
			}
			if n = sqlnorm.Normalize(strings.TrimSpace(op + " " + coll)); n.Text == "" {
				n = sqlnorm.Normalize(maskPath(s.Name))
			}
		}
		s.DBStatement, s.DBHash = clip(n.Text, maxValue), n.Hash
		if raw != "" {
			for _, k := range statementKeys {
				if _, ok := s.Attrs[k]; ok {
					s.Attrs[k] = s.DBStatement // literals never reach the disk
				}
			}
		}
		if sum := n.Summary(); sum != "" {
			s.Op = sum
		} else if op != "" {
			s.Op = strings.TrimSpace(op + " " + coll)
		}
		s.Op = clip(s.Op, maxName)
		if s.Name = maskPath(s.Name); raw != "" && (strings.Contains(raw, s.Name) || strings.Contains(s.Name, "'")) {
			s.Name = s.Op // some SDKs use the statement as the span name
		}
		return
	}

	method, route := str("http.request.method", "http.method"), str("http.route")
	switch {
	case method != "" && route != "" && s.IsEntry():
		s.Op = method + " " + route
	case str("rpc.service") != "":
		s.Op = str("rpc.service") + "/" + str("rpc.method")
	default:
		// Uninstrumented routers put the raw URL in the span name.
		s.Op = maskPath(s.Name)
	}
	s.Op = clip(s.Op, maxName)
	if !s.Error && s.IsEntry() && len(str("http.response.status_code", "http.status_code")) == 3 {
		s.Error = str("http.response.status_code", "http.status_code")[0] == '5'
	}
}

var shortWord = regexp.MustCompile(`^[A-Za-z_.]{1,32}$`)

// statementKeys hold a database statement, with the values it was called with.
var statementKeys = []string{"db.query.text", "db.statement"}

const unknownSystem = "unknown"

// The second word tells SQL from commands of other systems such as Redis SET.
var sqlStart = regexp.MustCompile(`(?is)^\s*(select\b|insert\s+into\b|update\s+\S+\s+set\b|delete\s+from\b|with\s+\S+.*\bas\b|merge\s+into\b|(create|alter|drop|truncate)\s+(table|index|view)\b)`)

var leadingComments = regexp.MustCompile(`^(?s:\s*/\*.*?\*/|\s*--[^\n]*\n)+`)

func guessSystem(statement string) string {
	if sqlStart.MatchString(leadingComments.ReplaceAllString(statement, "")) {
		return "other_sql"
	}
	return unknownSystem
}

// maskStatement is for places with no span to derive an operation from.
func maskStatement(statement string) string {
	if guessSystem(statement) != unknownSystem {
		return clip(sqlnorm.Normalize(statement).Text, maxValue)
	}
	op, _, _ := strings.Cut(strings.TrimSpace(statement), " ")
	if !shortWord.MatchString(op) {
		return "[redacted]"
	}
	return op
}

func isSQL(system string) bool {
	switch strings.ToLower(system) {
	case unknownSystem, "redis", "mongodb", "memcached", "elasticsearch", "opensearch", "dynamodb", "aws.dynamodb", "couchdb", "neo4j", "hbase":
		return false
	}
	return true
}

var idSegment = regexp.MustCompile(`^(\d+|[0-9a-fA-F-]{16,}|[A-Za-z_-]*\d[\w-]{7,})$`)

// maskPath replaces path segments that look like identifiers with {id} and
// drops any query string: "GET /users/42?x=1" becomes "GET /users/{id}".
func maskPath(s string) string {
	if !strings.Contains(s, "/") {
		return s
	}
	s, _, _ = strings.Cut(s, "?")
	parts := strings.Split(s, "/")
	for i, p := range parts {
		if i > 0 && idSegment.MatchString(p) {
			parts[i] = "{id}"
		}
	}
	return strings.Join(parts, "/")
}

func resource(r *respb.Resource) (*model.Resource, string, string) {
	out := &model.Resource{Attrs: attrs(r.GetAttributes())}
	service, _ := out.Attrs["service.name"].(string)
	if service = clip(service, 128); service == "" {
		service = unknownName
	}
	host, _ := out.Attrs["host.name"].(string)
	b, _ := json.Marshal(out.Attrs) // map keys are sorted, so this is canonical
	sum := sha256.Sum256(b)
	out.ID = hex.EncodeToString(sum[:8])
	return out, service, clip(host, 128)
}

// attrs converts attributes and removes the values of database statements.
func attrs(kvs []*common.KeyValue) map[string]any {
	m := scrubbed(kvs)
	for _, k := range statementKeys {
		if v, ok := m[k]; ok {
			m[k] = maskStatement(fmt.Sprint(v))
		}
	}
	return m
}

func scrubbed(kvs []*common.KeyValue) map[string]any {
	if len(kvs) == 0 {
		return nil
	}
	m := make(map[string]any, min(len(kvs), maxAttrs))
	for _, kv := range kvs {
		if len(m) >= maxAttrs {
			break
		}
		k := clip(kv.Key, maxName)
		m[k] = scrub(k, value(kv.Value, 0))
	}
	return m
}

var secretKey = regexp.MustCompile(`(?i)(authorization|cookie|password|passwd|secret|api[_.-]?key|access[_.-]?token|refresh[_.-]?token)`)

// scrub removes values that should never have been recorded. It is a safety
// net and not a guarantee: it works on well-known names only.
func scrub(k string, v any) any {
	s, ok := v.(string)
	switch {
	case secretKey.MatchString(k), strings.HasPrefix(k, "db.query.parameter."), strings.HasPrefix(k, "db.operation.parameter."):
		return "[redacted]"
	case !ok:
		return v
	case k == "exception.stacktrace":
		return clip(s, maxStack)
	case k == "url.query":
		return "[redacted]"
	case k == "url.full" || k == "http.url" || k == "http.target":
		s, _, _ = strings.Cut(s, "?")
		if i := strings.Index(s, "://"); i >= 0 { // userinfo
			if at := strings.IndexByte(s[i+3:], '@'); at >= 0 && !strings.Contains(s[i+3:i+3+at], "/") {
				s = s[:i+3] + s[i+3+at+1:]
			}
		}
	}
	return clip(s, maxValue)
}

func value(v *common.AnyValue, depth int) any {
	if v == nil || depth > 4 {
		return nil
	}
	switch x := v.Value.(type) {
	case *common.AnyValue_StringValue:
		return x.StringValue
	case *common.AnyValue_BoolValue:
		return x.BoolValue
	case *common.AnyValue_IntValue:
		return x.IntValue
	case *common.AnyValue_DoubleValue:
		if math.IsNaN(x.DoubleValue) || math.IsInf(x.DoubleValue, 0) { // not JSON
			return fmt.Sprint(x.DoubleValue)
		}
		return x.DoubleValue
	case *common.AnyValue_BytesValue:
		return clip(base64.StdEncoding.EncodeToString(x.BytesValue), maxValue)
	case *common.AnyValue_ArrayValue:
		vals := x.ArrayValue.GetValues()
		out := make([]any, 0, min(len(vals), maxAttrs))
		for _, e := range vals[:min(len(vals), maxAttrs)] {
			ev := value(e, depth+1)
			if s, ok := ev.(string); ok {
				ev = clip(s, maxValue)
			}
			out = append(out, ev)
		}
		return out
	case *common.AnyValue_KvlistValue:
		out := map[string]any{}
		for _, kv := range x.KvlistValue.GetValues() {
			if len(out) >= maxAttrs {
				break
			}
			out[clip(kv.Key, maxName)] = scrub(kv.Key, value(kv.Value, depth+1))
		}
		return out
	}
	return nil
}

// clip shortens s to at most n bytes without splitting a rune.
func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func Logs(req *collogs.ExportLogsServiceRequest, now time.Time) ([]*model.Log, Rejected) {
	var out []*model.Log
	var rej Rejected
	limit := uint64(now.Add(maxFuture).UnixNano())
	for _, rl := range req.ResourceLogs {
		_, service, host := resource(rl.Resource)
		for _, sl := range rl.ScopeLogs {
			for _, p := range sl.LogRecords {
				ts := p.TimeUnixNano
				if ts == 0 {
					ts = p.ObservedTimeUnixNano
				}
				if ts == 0 {
					ts = uint64(now.UnixNano())
				}
				if ts > limit {
					rej.add("log time more than one hour in the future")
					continue
				}
				l := &model.Log{TimeNS: int64(ts), Service: service, Host: host, Severity: int(p.SeverityNumber),
					SevText: clip(p.SeverityText, 32), Attrs: attrs(p.Attributes)}
				switch b := value(p.Body, 0).(type) {
				case nil:
				case string:
					l.Body = clip(b, 16<<10)
				default:
					j, _ := json.Marshal(b)
					l.Body = clip(string(j), 16<<10)
				}
				if l.SevText == "" {
					l.SevText = severityName(l.Severity)
				}
				if len(p.TraceId) == 16 {
					l.TraceID = model.TraceID(p.TraceId)
				}
				if len(p.SpanId) == 8 {
					l.SpanID = model.SpanID(p.SpanId)
				}
				out = append(out, l)
			}
		}
	}
	return out, rej
}

func severityName(n int) string {
	if n < 1 || n > 24 {
		return "UNSET"
	}
	return [...]string{"TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"}[(n-1)/4]
}

func Metrics(req *colmetrics.ExportMetricsServiceRequest, now time.Time) ([]*model.MetricPoint, Rejected) {
	var out []*model.MetricPoint
	var rej Rejected
	limit := uint64(now.Add(maxFuture).UnixNano())
	for _, rm := range req.ResourceMetrics {
		_, service, host := resource(rm.Resource)
		for _, sm := range rm.ScopeMetrics {
			for _, m := range sm.Metrics {
				add := func(p *model.MetricPoint, start, ts uint64, as []*common.KeyValue, temp metricspb.AggregationTemporality) {
					if ts == 0 || ts > limit {
						rej.add("metric time missing or more than one hour in the future")
						return
					}
					p.Name, p.Unit = clip(m.Name, maxName), clip(m.Unit, 32)
					p.Service, p.Host, p.Attrs = service, host, attrs(as)
					p.StartNS, p.TimeNS = int64(start), int64(ts)
					p.Cumulative = temp == metricspb.AggregationTemporality_AGGREGATION_TEMPORALITY_CUMULATIVE
					out = append(out, p)
				}
				switch d := m.Data.(type) {
				case *metricspb.Metric_Gauge:
					for _, p := range d.Gauge.DataPoints {
						if v, ok := number(p); ok {
							add(&model.MetricPoint{Type: model.MetricGauge, Value: v}, p.StartTimeUnixNano, p.TimeUnixNano, p.Attributes, 0)
						}
					}
				case *metricspb.Metric_Sum:
					for _, p := range d.Sum.DataPoints {
						if v, ok := number(p); ok {
							add(&model.MetricPoint{Type: model.MetricSum, Value: v, Monotonic: d.Sum.IsMonotonic},
								p.StartTimeUnixNano, p.TimeUnixNano, p.Attributes, d.Sum.AggregationTemporality)
						}
					}
				case *metricspb.Metric_Histogram:
					for _, p := range d.Histogram.DataPoints {
						if len(p.BucketCounts) != 0 && len(p.BucketCounts) != len(p.ExplicitBounds)+1 {
							rej.add("histogram bucket counts and bounds disagree")
							continue
						}
						h := &model.MetricPoint{Type: model.MetricHistogram, Count: p.Count, Sum: p.GetSum(), Counts: p.BucketCounts}
						h.Values = explicitMidpoints(p)
						add(h, p.StartTimeUnixNano, p.TimeUnixNano, p.Attributes, d.Histogram.AggregationTemporality)
					}
				case *metricspb.Metric_ExponentialHistogram:
					for _, p := range d.ExponentialHistogram.DataPoints {
						h := &model.MetricPoint{Type: model.MetricHistogram, Count: p.Count, Sum: p.GetSum()}
						exponentialBuckets(p, h)
						add(h, p.StartTimeUnixNano, p.TimeUnixNano, p.Attributes, d.ExponentialHistogram.AggregationTemporality)
					}
				default: // the legacy Summary type carries quantiles that cannot be merged
					rej.add("unsupported metric type for " + clip(m.Name, 64))
				}
			}
		}
	}
	return out, rej
}

func number(p *metricspb.NumberDataPoint) (float64, bool) {
	switch v := p.Value.(type) {
	case *metricspb.NumberDataPoint_AsDouble:
		return v.AsDouble, !math.IsNaN(v.AsDouble) && !math.IsInf(v.AsDouble, 0)
	case *metricspb.NumberDataPoint_AsInt:
		return float64(v.AsInt), true
	}
	return 0, false
}

// explicitMidpoints picks one value to stand for each bucket. The error of a
// percentile taken from it is bounded by half a bucket width.
func explicitMidpoints(p *metricspb.HistogramDataPoint) []float64 {
	b := p.ExplicitBounds
	out := make([]float64, len(p.BucketCounts))
	for i := range out {
		switch {
		case len(b) == 0:
			if p.Count > 0 {
				out[i] = p.GetSum() / float64(p.Count)
			}
		case i == 0:
			out[i] = b[0] / 2
			if p.Min != nil {
				out[i] = (min(*p.Min, b[0]) + b[0]) / 2
			}
		case i == len(b):
			out[i] = b[i-1]
			if p.Max != nil {
				out[i] = (b[i-1] + max(*p.Max, b[i-1])) / 2
			}
		default:
			out[i] = (b[i-1] + b[i]) / 2
		}
	}
	return out
}

func exponentialBuckets(p *metricspb.ExponentialHistogramDataPoint, h *model.MetricPoint) {
	if p.ZeroCount > 0 {
		h.Values, h.Counts = append(h.Values, 0), append(h.Counts, p.ZeroCount)
	}
	base := math.Pow(2, math.Pow(2, -float64(p.Scale)))
	for sign, side := range map[float64]*metricspb.ExponentialHistogramDataPoint_Buckets{1: p.Positive, -1: p.Negative} {
		counts := side.GetBucketCounts()
		for i, c := range counts[:min(len(counts), 4096)] {
			v := sign * math.Pow(base, float64(side.Offset)+float64(i)+0.5)
			if c > 0 && !math.IsInf(v, 0) && !math.IsNaN(v) {
				h.Values, h.Counts = append(h.Values, v), append(h.Counts, c)
			}
		}
	}
}

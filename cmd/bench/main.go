// bench measures a real TraceFlow process: how fast it accepts and stores spans
// over OTLP/HTTP, and how long queries take on the data that produced.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"math/rand/v2"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	common "go.opentelemetry.io/proto/otlp/common/v1"
	resource "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"

	"github.com/Nishan3411/traceflow/internal/control"
	"github.com/Nishan3411/traceflow/internal/demo"
)

func main() {
	port := flag.Int("port", 7430, "port for the server under test; gRPC uses the next one")
	spans := flag.Int("spans", 1_000_000, "spans to send")
	clients := flag.Int("clients", 8, "concurrent exporters")
	batch := flag.Int("batch", 500, "spans per request (OpenTelemetry SDKs send up to 512)")
	hours := flag.Float64("hours", 1, "spread the traces over this many past hours")
	repeat := flag.Int("queries", 200, "samples per query")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, *port, *spans, *clients, *batch, *repeat, time.Duration(*hours*float64(time.Hour))); err != nil {
		fmt.Fprintln(os.Stderr, "bench:", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, port, spans, clients, batch, repeat int, past time.Duration) (err error) {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "traceflow-bench-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	s := &demo.Stack{BinDir: filepath.Dir(exe), Dir: dir, Port: port, Password: control.NewSecret(), Key: "tf_ingest_" + control.NewSecret(), Output: os.Stderr,
		Env: []string{"TRACEFLOW_LOG_LEVEL=warn"}}
	defer func() { err = errors.Join(err, s.Close()) }()
	if err := s.StartServer(ctx); err != nil {
		return err
	}

	perRequest := batch / len(shape)
	requests := spans / (perRequest * len(shape))
	total := requests * perRequest * len(shape)
	fmt.Printf("machine    %s/%s, %d CPUs, %s; the load generator shares it with the server\n", runtime.GOOS, runtime.GOARCH, runtime.NumCPU(), runtime.Version())
	fmt.Printf("data       %d spans in %d traces of %d spans over %s, %d spans per request, %d exporters\n", total, total/len(shape), len(shape), past, perRequest*len(shape), clients)

	var next, sent, retries atomic.Int64
	var wg sync.WaitGroup
	var mu sync.Mutex
	var acks []time.Duration
	var firstErr error
	hc := &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: clients}}
	begin := time.Now()
	for range clients {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var mine []time.Duration
			var bad error
			for bad == nil {
				n := next.Add(1) - 1
				if n >= int64(requests) {
					break
				}
				body, e := proto.Marshal(payload(n, perRequest, requests, begin.Add(-past), past))
				if e != nil {
					bad = e
					break
				}
				sent.Add(int64(len(body)))
				for {
					t := time.Now()
					code, e := post(ctx, hc, s.URL()+"/v1/traces", s.Key, body)
					if e != nil {
						bad = e
					} else if code == http.StatusTooManyRequests { // as an SDK does
						retries.Add(1)
						time.Sleep(20 * time.Millisecond)
						continue
					} else if code != http.StatusOK {
						bad = fmt.Errorf("ingest answered %d", code)
					}
					mine = append(mine, time.Since(t))
					break
				}
			}
			mu.Lock()
			acks = append(acks, mine...)
			firstErr = errors.Join(firstErr, bad)
			mu.Unlock()
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return firstErr
	}
	accepted := time.Since(begin)
	for {
		n, err := stored(hc, s.URL())
		if err != nil {
			return err
		}
		if n >= total {
			break
		}
		if time.Since(begin) > 10*time.Minute {
			return fmt.Errorf("only %d of %d spans were stored", n, total)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		time.Sleep(20 * time.Millisecond)
	}
	done := time.Since(begin)
	fmt.Printf("ingest     %.0f spans/s until the last span was committed (%.1f s; all accepted after %.1f s)\n", float64(total)/done.Seconds(), done.Seconds(), accepted.Seconds())
	fmt.Printf("           %.0f MB of protobuf, %d requests answered 429 and retried\n", float64(sent.Load())/1e6, retries.Load())
	fmt.Printf("           request latency %s\n", summary(acks))

	var st struct {
		Stats struct{ Spans, Traces, Bytes int64 }
	}
	if err := s.API("GET", "status", nil, &st); err != nil {
		return err
	}
	if st.Stats.Spans != int64(total) {
		return fmt.Errorf("%d spans are stored, want %d", st.Stats.Spans, total)
	}
	fmt.Printf("storage    %.0f MB on disk, %.0f bytes per span with indexes and rollups\n", float64(st.Stats.Bytes)/1e6, float64(st.Stats.Bytes)/float64(total))

	// Let the settle step and the write-ahead log finish, so that queries are
	// measured on data at rest.
	time.Sleep(3 * time.Second)
	rng := fmt.Sprintf("range=%dm", int((past + 5*time.Minute).Minutes()))
	fmt.Printf("queries    %d samples each, one at a time, whole HTTP round trip\n", repeat)
	for _, q := range []struct {
		name string
		rows string // the list in the answer that must hold
		want int    // this many rows, so that an empty answer is not timed
		path func() string
	}{
		{"trace by ID", "spans", len(shape), func() string {
			id := traceID(rand.Int64N(int64(total / len(shape))))
			return "traces/" + hex.EncodeToString(id)
		}},
		{"search: newest 50 of a service", "traces", 50, func() string { return "traces?limit=50&service=orders&" + rng }},
		{"search: slowest 50 of a service", "traces", 50, func() string { return "traces?limit=50&sort=slowest&service=orders&" + rng }},
		{"search: errors only", "traces", 50, func() string { return "traces?limit=50&errors=1&" + rng }},
		{"service overview", "services", 4, func() string { return "overview?" + rng }},
		{"endpoint table, p50 to p99", "endpoints", 4, func() string { return "endpoints?" + rng }},
		{"service map", "edges", 3, func() string { return "map?" + rng }},
		{"SQL statement table", "queries", 3, func() string { return "queries?" + rng }},
	} {
		took := make([]time.Duration, 0, repeat)
		for range repeat {
			if err := ctx.Err(); err != nil {
				return err
			}
			p := q.path()
			t := time.Now()
			var got map[string]json.RawMessage
			if err := s.API("GET", p, nil, &got); err != nil {
				return err
			}
			took = append(took, time.Since(t))
			if inner, ok := got["trace"]; ok {
				json.Unmarshal(inner, &got)
			}
			var rows []json.RawMessage
			if json.Unmarshal(got[q.rows], &rows); len(rows) < q.want {
				return fmt.Errorf("%s: %d %s, want at least %d (fields %v)", q.name, len(rows), q.rows, q.want, slices.Collect(maps.Keys(got)))
			}
		}
		fmt.Printf("  %-33s %s\n", q.name, summary(took))
	}
	return nil
}

func post(ctx context.Context, hc *http.Client, url, key string, body []byte) (int, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/x-protobuf")
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := hc.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	_, err = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode, err
}

// stored reads how many spans the server has committed from its own metrics.
func stored(hc *http.Client, base string) (int, error) {
	resp, err := hc.Get(base + "/metrics")
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	n := 0
	for sc := bufio.NewScanner(resp.Body); sc.Scan(); {
		l := sc.Text()
		if !strings.HasPrefix(l, "traceflow_ingested_total{") || !strings.Contains(l, `"spans"`) {
			continue
		}
		v, err := strconv.ParseFloat(l[strings.LastIndexByte(l, ' ')+1:], 64)
		if err != nil {
			return 0, err
		}
		if strings.Contains(l, `"dropped"`) || strings.Contains(l, `"rejected"`) {
			if v > 0 {
				return 0, fmt.Errorf("the server lost spans: %s", l)
			}
		} else if strings.Contains(l, `"stored"`) {
			n = int(v)
		}
	}
	return n, nil
}

func summary(d []time.Duration) string {
	slices.Sort(d)
	at := func(p float64) float64 { return float64(d[min(len(d)-1, int(p*float64(len(d))))]) / 1e6 }
	return fmt.Sprintf("p50 %7.1f ms   p95 %7.1f ms   p99 %7.1f ms", at(.5), at(.95), at(.99))
}

// shape is one order as five services see it: parent index, service, name,
// kind, and start and length as fractions of the root.
var shape = []struct {
	parent        int
	service, name string
	kind          tracepb.Span_SpanKind
	start, length float64
	sql           string
}{
	{-1, "gateway", "POST /checkout", tracepb.Span_SPAN_KIND_SERVER, 0, 1, ""},
	{0, "gateway", "POST", tracepb.Span_SPAN_KIND_CLIENT, .02, .96, ""},
	{1, "orders", "POST /orders", tracepb.Span_SPAN_KIND_SERVER, .03, .94, ""},
	{2, "orders", "INSERT orders", tracepb.Span_SPAN_KIND_CLIENT, .05, .06, "INSERT INTO orders (customer, sku) VALUES (?, ?)"},
	{2, "orders", "POST", tracepb.Span_SPAN_KIND_CLIENT, .12, .2, ""},
	{4, "inventory", "POST /reserve", tracepb.Span_SPAN_KIND_SERVER, .13, .18, ""},
	{5, "inventory", "UPDATE stock", tracepb.Span_SPAN_KIND_CLIENT, .15, .1, "UPDATE stock SET reserved = reserved + 1 WHERE sku = %d"},
	{2, "orders", "POST", tracepb.Span_SPAN_KIND_CLIENT, .35, .55, ""},
	{7, "payment", "POST /charge", tracepb.Span_SPAN_KIND_SERVER, .36, .53, ""},
	{8, "payment", "SELECT cards", tracepb.Span_SPAN_KIND_CLIENT, .4, .05, "SELECT * FROM cards WHERE id = %d"},
}

func traceID(n int64) []byte {
	// Spread like random identifiers; an ordered key would flatter the store.
	r := rand.New(rand.NewPCG(uint64(n), 0x7466))
	b := make([]byte, 16)
	binary.BigEndian.PutUint64(b, r.Uint64()|1)
	binary.BigEndian.PutUint64(b[8:], r.Uint64())
	return b
}

func str(k, v string) *common.KeyValue {
	return &common.KeyValue{Key: k, Value: &common.AnyValue{Value: &common.AnyValue_StringValue{StringValue: v}}}
}

func num(k string, v int64) *common.KeyValue {
	return &common.KeyValue{Key: k, Value: &common.AnyValue{Value: &common.AnyValue_IntValue{IntValue: v}}}
}

func payload(n int64, traces, requests int, from time.Time, past time.Duration) *coltrace.ExportTraceServiceRequest {
	by := map[string]*tracepb.ScopeSpans{}
	out := &coltrace.ExportTraceServiceRequest{}
	for i := range int64(traces) {
		id := n*int64(traces) + i
		r := rand.New(rand.NewPCG(uint64(id), 1))
		start := from.Add(time.Duration(float64(past) * float64(id) / float64(int64(traces)*int64(requests)))).UnixNano()
		length := float64(150e6) * (.6 + r.ExpFloat64()*.4)
		failed := r.IntN(100) == 0
		tid := traceID(id)
		span := func(j int) []byte { return binary.BigEndian.AppendUint64(nil, uint64(id)<<8|uint64(j+1)) }
		for j, x := range shape {
			sc := by[x.service]
			if sc == nil {
				sc = &tracepb.ScopeSpans{Scope: &common.InstrumentationScope{Name: "bench"}}
				by[x.service] = sc
				out.ResourceSpans = append(out.ResourceSpans, &tracepb.ResourceSpans{ScopeSpans: []*tracepb.ScopeSpans{sc},
					Resource: &resource.Resource{Attributes: []*common.KeyValue{str("service.name", x.service), str("host.name", "bench-host")}}})
			}
			p := &tracepb.Span{TraceId: tid, SpanId: span(j), Name: x.name, Kind: x.kind,
				StartTimeUnixNano: uint64(start + int64(x.start*length)), EndTimeUnixNano: uint64(start + int64((x.start+x.length)*length))}
			if x.parent >= 0 {
				p.ParentSpanId = span(x.parent)
			}
			switch {
			case x.sql != "":
				q := x.sql
				if strings.Contains(q, "%d") {
					q = fmt.Sprintf(q, r.IntN(100_000))
				}
				p.Attributes = []*common.KeyValue{str("db.system.name", "postgresql"), str("db.query.text", q), str("db.namespace", "shop")}
			case x.kind == tracepb.Span_SPAN_KIND_SERVER:
				method, route, _ := strings.Cut(x.name, " ")
				code := int64(200)
				if failed && x.service == "payment" {
					code = 500
					p.Status = &tracepb.Status{Code: tracepb.Status_STATUS_CODE_ERROR, Message: "card processor refused"}
				}
				p.Attributes = []*common.KeyValue{str("http.request.method", method), str("http.route", route), str("url.path", route), num("http.response.status_code", code)}
			default:
				p.Attributes = []*common.KeyValue{str("http.request.method", x.name), str("server.address", "127.0.0.1"), num("http.response.status_code", 200)}
			}
			sc.Spans = append(sc.Spans, p)
		}
	}
	return out
}

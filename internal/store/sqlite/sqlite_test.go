package sqlite

import (
	"context"
	"encoding/binary"
	"fmt"
	"math"
	"math/rand/v2"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/store"
)

var (
	ctx = context.Background()
	t0  = time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC).UnixNano()
)

const ms = int64(time.Millisecond)

func open(t *testing.T, mod func(*Options)) *Store {
	t.Helper()
	o := Options{Path: filepath.Join(t.TempDir(), "t.db")}
	if mod != nil {
		mod(&o)
	}
	s, err := Open(o)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func tid(n int) (id model.TraceID) { binary.BigEndian.PutUint64(id[8:], uint64(n)); return }
func sid(n int) (id model.SpanID)  { binary.BigEndian.PutUint64(id[:], uint64(n)); return }

func span(trace, id, parent int, svc, op string, kind model.SpanKind, start, dur int64) *model.Span {
	return &model.Span{TraceID: tid(trace), SpanID: sid(id), ParentID: sid(parent), Service: svc, Op: op, Name: op, Kind: kind, StartNS: start, DurationNS: dur}
}

func write(t *testing.T, s *Store, spans ...*model.Span) store.Written {
	t.Helper()
	w, err := s.Write(ctx, &store.Batch{Spans: spans})
	if err != nil {
		t.Fatal(err)
	}
	return w
}

func rollups(t *testing.T, s *Store, q store.RollupQuery) []store.Rollup {
	t.Helper()
	r, err := s.Rollups(ctx, q)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// A retried export must change nothing: not the spans, not the rollups, not
// the trace summary and not the error count.
func TestRetriedExportIsCountedOnce(t *testing.T) {
	s := open(t, nil)
	a := span(1, 1, 0, "api", "GET /x", model.KindServer, t0, 100*ms)
	a.Error = true
	b := span(1, 2, 1, "api", "work", model.KindInternal, t0, 50*ms)
	if w := write(t, s, a, b); w.Spans != 2 || len(w.NewErrors) != 1 {
		t.Fatalf("%+v", w)
	}
	if w := write(t, s, a, b); w.Spans != 0 || w.Duplicates != 2 || len(w.NewErrors) != 0 {
		t.Fatalf("%+v", w)
	}
	r := rollups(t, s, store.RollupQuery{Kind: store.RollupEndpoint, From: t0 - 1e9, To: t0 + 1e10})
	if len(r) != 1 || r[0].Count != 1 || r[0].Errors != 1 {
		t.Fatalf("%+v", r)
	}
	ts, err := s.SearchTraces(ctx, store.TraceQuery{From: t0 - 1, To: t0 + 1})
	if err != nil || len(ts) != 1 || ts[0].Spans != 2 || ts[0].Errors != 1 || ts[0].DurationNS != 100*ms {
		t.Fatalf("%+v %v", ts, err)
	}
	if e, _ := s.Errors(ctx, "", "", 0, 10); len(e) != 1 || e[0].Count != 1 {
		t.Fatalf("%+v", e)
	}
}

func TestSpanRoundTrip(t *testing.T) {
	s := open(t, nil)
	in := span(9, 1, 0, "api", "SELECT users", model.KindClient, t0, 5)
	in.Name, in.StatusMsg, in.Host, in.Peer, in.Error = "query", "boom", "h", "db1", true
	in.DBSystem, in.DBStatement, in.DBHash = "postgresql", "SELECT ?", "abc"
	in.Attrs = map[string]any{"k": "v"}
	in.Events = []model.Event{{TimeNS: 7, Name: "e"}}
	in.Links = []model.Link{{TraceID: tid(3), SpanID: sid(4)}}
	in.Resource = &model.Resource{ID: "r1", Attrs: map[string]any{"service.version": "1.2"}}
	write(t, s, in)
	got, err := s.Trace(ctx, tid(9))
	if err != nil || len(got) != 1 {
		t.Fatal(got, err)
	}
	g := got[0]
	if g.Name != "query" || g.Op != "SELECT users" || g.StatusMsg != "boom" || g.Host != "h" || g.Peer != "db1" || !g.Error ||
		g.DBStatement != "SELECT ?" || g.Attrs["k"] != "v" || g.Events[0].Name != "e" || g.Links[0] != in.Links[0] ||
		g.Resource.Attrs["service.version"] != "1.2" || g.Kind != model.KindClient {
		t.Fatalf("%+v", g)
	}
	if _, err := s.Trace(ctx, tid(10)); err != store.ErrNotFound {
		t.Fatal(err)
	}
}

// Downsampling must not change any count or percentile, whatever mix of
// resolutions a query happens to cross, and data arriving after its bucket was
// compacted must still be included exactly once.
func TestCompactionPreservesAggregates(t *testing.T) {
	s := open(t, func(o *Options) { o.FineFor, o.MidFor = time.Hour, 6*time.Hour })
	r := rand.New(rand.NewPCG(1, 1))
	var exact []float64
	n := 0
	add := func(at int64) *model.Span {
		n++
		d := int64(math.Exp(r.NormFloat64()+3) * 1e6)
		exact = append(exact, float64(d)/1e6)
		return span(n, n, 0, "api", "GET /x", model.KindServer, at-d, d)
	}
	var batch []*model.Span
	for i := range 6000 {
		batch = append(batch, add(t0+int64(i)*int64(4*time.Second)))
	}
	write(t, s, batch...)
	q := store.RollupQuery{Kind: store.RollupEndpoint, From: t0 - int64(time.Hour), To: t0 + int64(24*time.Hour)}
	before := rollups(t, s, q)[0]
	now := t0 + int64(7*time.Hour)
	rep, err := s.Maintain(ctx, now)
	if err != nil || rep.RollupsCompacted == 0 {
		t.Fatal(rep, err)
	}
	after := rollups(t, s, q)[0]
	if after.Count != before.Count || string(after.Sketch.Encode()) != string(before.Sketch.Encode()) || after.MaxNS != before.MaxNS {
		t.Fatal("compaction changed the aggregates")
	}
	var res int
	s.r.QueryRow("SELECT count(DISTINCT res) FROM rollups").Scan(&res)
	if res != 3 {
		t.Fatalf("expected all three resolutions to be in use, got %d", res)
	}
	write(t, s, add(t0+1)) // late by seven hours
	if _, err := s.Maintain(ctx, now); err != nil {
		t.Fatal(err)
	}
	final := rollups(t, s, q)[0]
	if final.Count != 6001 {
		t.Fatalf("count %d", final.Count)
	}
	slices.Sort(exact)
	want := exact[int(math.Ceil(.99*6001))-1]
	if got := final.Sketch.Quantile(.99); math.Abs(got-want)/want > 0.0101 {
		t.Fatalf("p99 %v, exact %v", got, want)
	}
}

func TestRetention(t *testing.T) {
	s := open(t, func(o *Options) { o.SpansFor, o.LogsFor = time.Hour, time.Hour })
	var spans []*model.Span
	for i := range 9000 { // more than two maintenance chunks
		spans = append(spans, span(i+1, i+1, 0, "a", "o", model.KindServer, t0+int64(i)*int64(time.Second), ms))
	}
	write(t, s, spans...)
	s.Write(ctx, &store.Batch{Logs: []*model.Log{{TimeNS: t0, Service: "a", Body: "old"}, {TimeNS: t0 + int64(3*time.Hour), Service: "a", Body: "new"}}})
	now := t0 + int64(2*time.Hour) // 3600 s of data is out of date
	rep, err := s.Maintain(ctx, now)
	if err != nil || rep.SpansDeleted != 3600 || rep.LogsDeleted != 1 {
		t.Fatalf("%+v %v", rep, err)
	}
	if _, err := s.Trace(ctx, tid(1)); err != store.ErrNotFound {
		t.Fatal("expired trace still readable")
	}
	if _, err := s.Trace(ctx, tid(3601)); err != nil {
		t.Fatal("a live trace was deleted")
	}
	if r := rollups(t, s, store.RollupQuery{Kind: store.RollupEndpoint, From: t0, To: now * 2}); r[0].Count != 9000 {
		t.Fatal("rollups must outlive raw spans")
	}
}

func TestSizeLimit(t *testing.T) {
	s := open(t, func(o *Options) { o.MaxBytes = 2 << 20 })
	for b := range 5 {
		var spans []*model.Span
		for i := range 4000 {
			n := b*4000 + i + 1
			sp := span(n, n, 0, "a", "o", model.KindServer, t0+int64(n)*ms, ms)
			sp.Attrs = map[string]any{"pad": fmt.Sprintf("%0200d", n)}
			spans = append(spans, sp)
		}
		write(t, s, spans...)
	}
	if _, err := s.Maintain(ctx, t0); err != nil {
		t.Fatal(err)
	}
	st, _ := s.Stats(ctx)
	if st.Bytes > 2<<20 || st.Spans == 0 {
		t.Fatalf("%+v", st)
	}
	if _, err := s.Trace(ctx, tid(20000)); err != nil {
		t.Fatal("the newest trace must survive")
	}
}

func TestServiceEdges(t *testing.T) {
	s := open(t, func(o *Options) { o.EdgeTTL = time.Second })
	cl := func(tr, id int) *model.Span { return span(tr, id, 0, "web", "call", model.KindClient, t0, 30*ms) }
	srv := func(tr, id, p int) *model.Span {
		return span(tr, id, p, "orders", "GET /o", model.KindServer, t0+5*ms, 20*ms)
	}
	write(t, s, srv(1, 2, 1)) // the callee arrives first
	write(t, s, cl(1, 1))
	write(t, s, cl(2, 1)) // the caller arrives first
	write(t, s, srv(2, 2, 1))
	write(t, s, span(3, 1, 0, "cron", "job", model.KindInternal, t0, 30*ms)) // not a client span: resolved by lookup
	write(t, s, srv(3, 2, 1))
	db := span(4, 1, 0, "orders", "SELECT o", model.KindClient, t0, 3*ms)
	db.DBSystem, db.DBHash = "sqlite", "h"
	ext := span(5, 1, 0, "orders", "call", model.KindClient, t0, 3*ms)
	ext.Peer = "bank.example"
	write(t, s, db, ext, srv(6, 2, 1)) // the last has a parent that never arrives
	if err := s.Settle(ctx, time.Now().Add(time.Minute).UnixNano()); err != nil {
		t.Fatal(err)
	}
	got := map[string]uint64{}
	for _, r := range rollups(t, s, store.RollupQuery{Kind: store.RollupEdge, From: t0, To: t0 + 1e10}) {
		got[r.K1+">"+r.K2+" "+r.K3] = r.Count
	}
	want := map[string]uint64{"web>orders http": 2, "cron>orders http": 1, "orders>sqlite db": 1, "orders>bank.example external": 1}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("got %v want %v", got, want)
	}
	if st, _ := s.Stats(ctx); st.EdgesUnpaired != 1 {
		t.Fatalf("unpaired %d", st.EdgesUnpaired)
	}
}

func TestNPlusOne(t *testing.T) {
	s := open(t, nil)
	q := func(tr, id int, start int64) *model.Span {
		x := span(tr, id, 1, "orders", "SELECT items", model.KindClient, start, 4*ms)
		x.DBSystem, x.DBHash, x.DBStatement = "sqlite", "h1", "SELECT * FROM items WHERE id = ?"
		return x
	}
	loop, fan, few := []*model.Span{span(1, 1, 0, "orders", "loadOrder", model.KindInternal, t0, 100*ms)}, []*model.Span{}, []*model.Span{}
	for i := range 8 {
		loop = append(loop, q(1, 10+i, t0+int64(i)*5*ms)) // sequential
		fan = append(fan, q(2, 10+i, t0))                 // concurrent
	}
	for i := range 4 {
		few = append(few, q(3, 10+i, t0+int64(i)*5*ms)) // below the minimum
	}
	write(t, s, loop[:4]...)
	write(t, s, loop[4:]...) // split across batches
	write(t, s, append(fan, few...)...)
	if err := s.Settle(ctx, time.Now().Add(time.Minute).UnixNano()); err != nil {
		t.Fatal(err)
	}
	got, err := s.NPlusOnes(ctx, "orders", 0)
	if err != nil || len(got) != 1 {
		t.Fatalf("%+v %v", got, err)
	}
	if g := got[0]; g.Op != "loadOrder" || g.MaxRepeats != 8 || g.Traces != 1 || g.AvgTotalMS != 32 || g.SampleTrace != tid(1).String() {
		t.Fatalf("%+v", g)
	}
}

func TestErrorRegression(t *testing.T) {
	s := open(t, nil)
	fail := func(n int, at int64) *model.Span {
		x := span(n, 1, 0, "pay", "POST /charge", model.KindServer, at, ms)
		x.Error, x.StatusMsg = true, fmt.Sprintf("declined order %d", n)
		return x
	}
	write(t, s, fail(1, t0), fail(2, t0+ms))
	g, _ := s.Errors(ctx, "pay", "open", 0, 10)
	if len(g) != 1 || g[0].Count != 2 || g[0].Message != "declined order 2" {
		t.Fatalf("%+v", g)
	}
	fp := g[0].Fingerprint
	if err := s.SetErrorStatus(ctx, fp, "resolved", t0+100*ms); err != nil {
		t.Fatal(err)
	}
	write(t, s, fail(3, t0+50*ms)) // from before the fix, merely delivered late
	if g, _ := s.Error(ctx, fp); g.Status != "resolved" || g.Count != 3 {
		t.Fatalf("%+v", g)
	}
	w := write(t, s, fail(4, t0+200*ms))
	if g, _ := s.Error(ctx, fp); g.Status != "open" || !g.Regressed || len(w.NewErrors) != 1 {
		t.Fatalf("%+v", g)
	}
	if err := s.SetErrorStatus(ctx, "nope", "open", 0); err != store.ErrNotFound {
		t.Fatal(err)
	}
}

func TestCumulativeCounters(t *testing.T) {
	s := open(t, nil)
	pt := func(at int64, start int64, v float64) *model.MetricPoint {
		return &model.MetricPoint{Name: "reqs", Type: model.MetricSum, Service: "a", Monotonic: true, Cumulative: true, StartNS: start, TimeNS: at, Value: v}
	}
	for _, p := range []*model.MetricPoint{
		pt(t0, 1, 100),      // baseline: unknown history, no increase
		pt(t0+1*ms, 1, 130), // +30
		pt(t0+1*ms, 1, 130), // retried sample
		pt(t0+2*ms, 1, 150), // +20
		pt(t0+3*ms, 9, 7),   // restarted: +7
	} {
		if _, err := s.Write(ctx, &store.Batch{Metrics: []*model.MetricPoint{p}}); err != nil {
			t.Fatal(err)
		}
	}
	ser, err := s.MetricSeries(ctx, store.MetricQuery{Name: "reqs", From: t0, To: t0 + 1e10})
	if err != nil || len(ser) != 1 || ser[0].Points[0].Sum != 57 {
		t.Fatalf("%+v %v", ser, err)
	}
}

func TestHistogramMetricPercentiles(t *testing.T) {
	s := open(t, nil)
	h := &model.MetricPoint{Name: "lat", Type: model.MetricHistogram, Service: "a", TimeNS: t0, Count: 100, Sum: 1000, Values: []float64{5, 50}, Counts: []uint64{90, 10}}
	s.Write(ctx, &store.Batch{Metrics: []*model.MetricPoint{h}})
	ser, _ := s.MetricSeries(ctx, store.MetricQuery{Name: "lat", From: t0, To: t0 + 1e10})
	if p := ser[0].Points[0]; math.Abs(p.P50-5) > .05 || math.Abs(p.P95-50) > .5 || p.Avg != 10 {
		t.Fatalf("%+v", p)
	}
}

func TestCardinalityLimits(t *testing.T) {
	s := open(t, func(o *Options) { o.MaxOpsPerService, o.MaxSeries = 5, 3 })
	for i := range 50 {
		write(t, s, span(i+1, 1, 0, "a", fmt.Sprintf("GET /%d-x", i), model.KindServer, t0, ms))
	}
	r := rollups(t, s, store.RollupQuery{Kind: store.RollupEndpoint, From: t0, To: t0 + 1e10})
	if len(r) != 6 {
		t.Fatalf("%d series, want 5 plus (other)", len(r))
	}
	var pts []*model.MetricPoint
	for i := range 10 {
		pts = append(pts, &model.MetricPoint{Name: fmt.Sprint(i), Type: model.MetricGauge, TimeNS: t0})
	}
	if w, _ := s.Write(ctx, &store.Batch{Metrics: pts}); w.Dropped != 7 {
		t.Fatalf("%+v", w)
	}
}

func TestStateSurvivesReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.db")
	for i := 1; i <= 3; i++ {
		s, err := Open(Options{Path: path})
		if err != nil {
			t.Fatal(err)
		}
		write(t, s, span(i, 1, 0, "a", "o", model.KindServer, t0, ms))
		if r := rollups(t, s, store.RollupQuery{Kind: store.RollupEndpoint, From: t0, To: t0 + 1e10}); r[0].Count != uint64(i) {
			t.Fatalf("after reopen %d: %+v", i, r)
		}
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

// A failed transaction must leave the in-memory caches consistent with the
// database, otherwise later rows would refer to names that do not exist.
func TestRollbackKeepsCachesConsistent(t *testing.T) {
	s := open(t, nil)
	c, cancel := context.WithCancel(ctx)
	cancel()
	b := &store.Batch{Spans: []*model.Span{span(1, 1, 0, "fresh", "op", model.KindServer, t0, ms)}}
	if _, err := s.Write(c, b); err == nil {
		t.Fatal("expected the cancelled write to fail")
	}
	tx, _ := s.begin(ctx)
	tx.spans(b.Spans, &store.Written{})
	tx.err = context.Canceled // fail after the rows and names were created
	tx.finish()
	if len(s.names) != 0 {
		t.Fatalf("names left behind: %v", s.names)
	}
	write(t, s, b.Spans...)
	if ts, _ := s.SearchTraces(ctx, store.TraceQuery{From: t0, To: t0 + 1, Service: "fresh", Op: "op"}); len(ts) != 1 || ts[0].RootService != "fresh" {
		t.Fatalf("%+v", ts)
	}
}

func TestSearchFilters(t *testing.T) {
	s := open(t, nil)
	for i := 1; i <= 20; i++ {
		root := span(i, 1, 0, "web", "GET /", model.KindServer, t0+int64(i)*ms, int64(i)*10*ms)
		in := span(i, 2, 1, "orders", "GET /o", model.KindServer, t0+int64(i)*ms, ms)
		in.Error = i%10 == 0
		write(t, s, root, in)
	}
	base := store.TraceQuery{From: t0, To: t0 + 1e10}
	for name, c := range map[string]struct {
		mod  func(*store.TraceQuery)
		want []int
	}{
		"newest":     {func(q *store.TraceQuery) { q.Limit = 2 }, []int{20, 19}},
		"service op": {func(q *store.TraceQuery) { q.Service, q.Op, q.Limit = "orders", "GET /o", 1 }, []int{20}},
		"service":    {func(q *store.TraceQuery) { q.Service, q.MaxDurationNS = "orders", 10*ms }, []int{1}},
		"errors":     {func(q *store.TraceQuery) { q.ErrorsOnly = true }, []int{20, 10}},
		"slowest":    {func(q *store.TraceQuery) { q.SortSlowest, q.MinDurationNS = true, 190*ms }, []int{20, 19}},
		"cursor":     {func(q *store.TraceQuery) { q.BeforeNS, q.Limit = t0+5*ms, 1 }, []int{4}},
		"unknown":    {func(q *store.TraceQuery) { q.Service = "nope" }, nil},
	} {
		q := base
		c.mod(&q)
		ts, err := s.SearchTraces(ctx, q)
		if err != nil {
			t.Fatal(name, err)
		}
		var got []int
		for _, x := range ts {
			got = append(got, int(binary.BigEndian.Uint64(x.TraceID[8:])))
		}
		if !slices.Equal(got, c.want) {
			t.Errorf("%s: %v want %v", name, got, c.want)
		}
	}
	e, err := s.Entries(ctx, "web", "GET /", t0, t0+1e10, 5)
	if err != nil || len(e) != 5 || e[0].DurationNS != 10*ms || e[4].StartNS < t0+16*ms {
		t.Fatalf("stride sample %+v %v", e, err)
	}
}

func TestLogs(t *testing.T) {
	s := open(t, nil)
	s.Write(ctx, &store.Batch{Logs: []*model.Log{
		{TimeNS: t0, Service: "a", Severity: 9, SevText: "INFO", Body: "100% done", TraceID: tid(1)},
		{TimeNS: t0 + 1, Service: "a", Severity: 17, SevText: "ERROR", Body: "failed", Attrs: map[string]any{"exception.type": "IOError"}},
	}})
	for _, c := range []struct {
		q    store.LogQuery
		want int
	}{
		{store.LogQuery{From: t0, To: t0 + 9}, 2}, {store.LogQuery{From: t0, To: t0 + 9, MinSeverity: 17}, 1},
		{store.LogQuery{From: t0, To: t0 + 9, Contains: "0% d"}, 1}, {store.LogQuery{From: t0, To: t0 + 9, Contains: "_"}, 0},
		{store.LogQuery{TraceID: tid(1)}, 1},
	} {
		if got, err := s.Logs(ctx, c.q); err != nil || len(got) != c.want {
			t.Errorf("%+v: %d, %v", c.q, len(got), err)
		}
	}
	if e, _ := s.Errors(ctx, "a", "", 0, 1); len(e) != 1 || e[0].Type != "IOError" {
		t.Fatalf("%+v", e)
	}
}

func BenchmarkWrite(b *testing.B) {
	s, err := Open(Options{Path: filepath.Join(b.TempDir(), "b.db")})
	if err != nil {
		b.Fatal(err)
	}
	defer s.Close()
	n := 0
	for b.Loop() {
		batch := &store.Batch{}
		for range 200 {
			n++
			for j := range 10 {
				kind := model.KindInternal
				if j%3 == 0 {
					kind = model.KindServer
				}
				sp := span(n*7919, j+1, j, fmt.Sprint("svc", j%5), fmt.Sprint("op", j), kind, t0+int64(n)*ms, 5*ms)
				sp.Attrs = map[string]any{"http.route": "/orders/{id}", "http.request.method": "GET", "http.response.status_code": 200, "user.tier": "gold"}
				batch.Spans = append(batch.Spans, sp)
			}
		}
		if _, err := s.Write(ctx, batch); err != nil {
			b.Fatal(err)
		}
	}
	b.ReportMetric(float64(n*10)/b.Elapsed().Seconds(), "spans/s")
}

func TestLogVolumeMatchesTheLogs(t *testing.T) {
	s := open(t, nil)
	b := &store.Batch{}
	for i := range 60 {
		sev := []int{9, 9, 13, 17}[i%4]
		b.Logs = append(b.Logs, &model.Log{TimeNS: t0 + int64(i)*1e9, Service: []string{"api", "pay"}[i%2], Severity: sev, Body: fmt.Sprintf("line %d", i)})
	}
	if _, err := s.Write(ctx, b); err != nil {
		t.Fatal(err)
	}
	for _, q := range []store.LogQuery{{}, {Service: "pay"}, {MinSeverity: 13}, {Contains: "line 1"}, {BeforeNS: t0 + 30e9}, {Service: "nobody"}} {
		q.From, q.To, q.Limit = t0, t0+60e9, 1000
		logs, err := s.Logs(ctx, q)
		if err != nil {
			t.Fatal(err)
		}
		v, err := s.LogVolume(ctx, q, 10e9)
		if err != nil {
			t.Fatal(err)
		}
		var n, warn, bad int64
		for _, x := range v {
			n, warn, bad = n+x.Count, warn+x.Warn, bad+x.Error
		}
		var w2, b2 int64
		for _, l := range logs {
			if l.Severity >= 17 {
				b2++
			} else if l.Severity >= 13 {
				w2++
			}
		}
		if n != int64(len(logs)) || warn != w2 || bad != b2 {
			t.Fatalf("%+v: %d %d %d in buckets, %d %d %d lines", q, n, warn, bad, len(logs), w2, b2)
		}
	}
}

// A scatter of a busy period needs requests from all of it, not the newest.
func TestSpreadCoversTheWindow(t *testing.T) {
	s := open(t, nil)
	b := &store.Batch{}
	for i := range 2000 {
		b.Spans = append(b.Spans, span(i+1, 1, 0, "pay", "x", model.KindServer, t0+int64(i)*1_037_000, 5*ms))
	}
	if _, err := s.Write(ctx, b); err != nil {
		t.Fatal(err)
	}
	ts, err := s.SearchTraces(ctx, store.TraceQuery{From: t0, To: t0 + 3e9, Limit: 100, Spread: true})
	if err != nil || len(ts) < 50 || len(ts) > 100 {
		t.Fatalf("%d traces, %v", len(ts), err)
	}
	var early int
	for _, x := range ts {
		if x.StartNS < t0+1_037_000_000 {
			early++
		}
	}
	if early < len(ts)/3 || early > 2*len(ts)/3 {
		t.Fatalf("%d of %d are from the first half", early, len(ts))
	}
	if ts, _ := s.SearchTraces(ctx, store.TraceQuery{From: t0, To: t0 + 5e7, Limit: 100, Spread: true}); len(ts) != 49 {
		t.Fatalf("a short window is given whole, got %d", len(ts))
	}
}

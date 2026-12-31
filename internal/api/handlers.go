package api

import (
	"cmp"
	"encoding/json"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Nishan3411/traceflow/internal/control"
	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/rootcause"
	"github.com/Nishan3411/traceflow/internal/store"
	"github.com/Nishan3411/traceflow/internal/tracetree"
)

const maxRange = 90 * 24 * time.Hour

// window reads ?range=15m, optionally with ?to=<unix ms>.
func (s *Server) window(r *http.Request) (from, to, step int64, err error) {
	q := r.URL.Query()
	d := 15 * time.Minute
	if v := q.Get("range"); v != "" {
		if days, ok := strings.CutSuffix(v, "d"); ok {
			n, e := strconv.Atoi(days)
			d, err = time.Duration(n)*24*time.Hour, e
		} else {
			d, err = time.ParseDuration(v)
		}
		if err != nil || d < time.Second || d > maxRange {
			return 0, 0, 0, bad("range must look like 15m, 6h or 7d, up to 90d")
		}
	}
	to = time.Now().UnixNano()
	if v := q.Get("to"); v != "" {
		ms, e := strconv.ParseInt(v, 10, 64)
		if e != nil || ms <= 0 || ms > math.MaxInt64/1_000_000 {
			return 0, 0, 0, bad("to must be a unix time in milliseconds")
		}
		to = ms * 1e6
	}
	// Around 120 points, on a width that is a whole number of stored buckets.
	w := s.Store.BucketNS()
	step = w
	for _, n := range []int64{1, 3, 6, 30, 60, 180, 360, 2160, 8640} {
		if step = w * n; int64(d)/step <= 130 {
			break
		}
	}
	return to - int64(d), to, step, nil
}

func intParam(r *http.Request, name string, def int) (int, error) {
	v := r.URL.Query().Get(name)
	if v == "" {
		return def, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 {
		return 0, bad(name + " must be a non-negative number")
	}
	return n, nil
}

func ms(ns int64) float64 { return float64(ns) / 1e6 }

type red struct {
	Service   string  `json:"service"`
	Op        string  `json:"op,omitempty"`
	Count     uint64  `json:"count"`
	Rate      float64 `json:"rate"` // per second
	Errors    uint64  `json:"errors"`
	ErrorRate float64 `json:"error_rate"`
	P50       float64 `json:"p50"`
	P95       float64 `json:"p95"`
	P99       float64 `json:"p99"`
	Max       float64 `json:"max"`
	Exemplar  string  `json:"exemplar,omitempty"`
	Spark     []point `json:"spark,omitempty"`
}

type point struct {
	T         float64 `json:"t"`
	Count     uint64  `json:"count"`
	Rate      float64 `json:"rate"`
	ErrorRate float64 `json:"error_rate"`
	P50       float64 `json:"p50"`
	P95       float64 `json:"p95"`
	P99       float64 `json:"p99"`
	Exemplar  string  `json:"exemplar,omitempty"`
}

func toRED(x *store.Rollup, seconds float64) red {
	r := red{Service: x.K1, Op: x.K2, Count: x.Count, Rate: float64(x.Count) / seconds, Errors: x.Errors, ErrorRate: x.ErrorRate(),
		P50: x.Sketch.Quantile(.5), P95: x.Sketch.Quantile(.95), P99: x.Sketch.Quantile(.99), Max: ms(x.MaxNS)}
	if !x.Exemplar.IsZero() {
		r.Exemplar = x.Exemplar.String()
	}
	return r
}

func toPoint(x *store.Rollup, step int64) point {
	r := toRED(x, float64(step)/1e9)
	return point{T: ms(x.Bucket), Count: r.Count, Rate: r.Rate, ErrorRate: r.ErrorRate, P50: r.P50, P95: r.P95, P99: r.P99, Exemplar: r.Exemplar}
}

// redTable loads totals per key plus a time series for each.
func (s *Server) redTable(r *http.Request, kind store.RollupKind, service string, perOp bool) ([]red, error) {
	from, to, step, err := s.window(r)
	if err != nil {
		return nil, err
	}
	q := store.RollupQuery{Kind: kind, From: from, To: to, K1: service, MergeK2: !perOp}
	totals, err := s.Store.Rollups(r.Context(), q)
	if err != nil {
		return nil, err
	}
	q.Step = step
	rows, err := s.Store.Rollups(r.Context(), q)
	if err != nil {
		return nil, err
	}
	spark := map[[2]string][]point{}
	for i := range rows {
		k := [2]string{rows[i].K1, rows[i].K2}
		spark[k] = append(spark[k], toPoint(&rows[i], step))
	}
	out := []red{}
	for i := range totals {
		x := toRED(&totals[i], float64(to-from)/1e9)
		x.Spark = spark[[2]string{x.Service, x.Op}]
		out = append(out, x)
	}
	return out, nil
}

func (s *Server) status(r *http.Request) (any, error) {
	st, err := s.Store.Stats(r.Context())
	if err != nil {
		return nil, err
	}
	return map[string]any{"version": s.Version, "stats": map[string]any{"spans": st.Spans, "traces": st.Traces, "logs": st.Logs, "series": st.Series,
		"rollups": st.Rollups, "bytes": st.Bytes, "queued": s.Pipe.Waiting(), "edges_unpaired": st.EdgesUnpaired},
		"channels": s.Notify.Names(), "claude": s.Explain.Remote(), "settings": s.Info}, nil
}

func (s *Server) overview(r *http.Request) (any, error) {
	from, to, step, err := s.window(r)
	if err != nil {
		return nil, err
	}
	services, err := s.redTable(r, store.RollupEndpoint, "", false)
	if err != nil {
		return nil, err
	}
	alerts, err := s.DB.Alerts([]string{control.StateFiring}, 50)
	if err != nil {
		return nil, err
	}
	errs, err := s.Store.Errors(r.Context(), "", "open", from, 8)
	if err != nil {
		return nil, err
	}
	slow, err := s.Store.SearchTraces(r.Context(), store.TraceQuery{From: from, To: to, SortSlowest: true, Limit: 8})
	if err != nil {
		return nil, err
	}
	return map[string]any{"from": ms(from), "to": ms(to), "step": ms(step), "services": services, "alerts": alerts, "errors": nonNil(errs), "slow_traces": nonNil(slow)}, nil
}

func nonNil[T any](v []T) []T {
	if v == nil {
		return []T{}
	}
	return v
}

func (s *Server) services(r *http.Request) (any, error) {
	return wrap("services")(s.redTable(r, store.RollupEndpoint, "", false))
}

func (s *Server) endpoints(r *http.Request) (any, error) {
	return wrap("endpoints")(s.redTable(r, store.RollupEndpoint, r.URL.Query().Get("service"), true))
}

func (s *Server) timeseries(r *http.Request) (any, error) {
	from, to, step, err := s.window(r)
	if err != nil {
		return nil, err
	}
	q := r.URL.Query()
	if q.Get("service") == "" {
		return nil, bad("service is required")
	}
	rows, err := s.Store.Rollups(r.Context(), store.RollupQuery{Kind: store.RollupEndpoint, From: from, To: to, Step: step,
		K1: q.Get("service"), K2: q.Get("op"), MergeK2: q.Get("op") == ""})
	if err != nil {
		return nil, err
	}
	pts := []point{}
	for i := range rows {
		pts = append(pts, toPoint(&rows[i], step))
	}
	return map[string]any{"from": ms(from), "to": ms(to), "step": ms(step), "points": pts}, nil
}

func (s *Server) traces(r *http.Request) (any, error) {
	from, to, _, err := s.window(r)
	if err != nil {
		return nil, err
	}
	q := r.URL.Query()
	tq := store.TraceQuery{From: from, To: to, Service: q.Get("service"), Op: q.Get("op"), ErrorsOnly: q.Get("errors") == "1", SortSlowest: q.Get("sort") == "slowest", Spread: q.Get("spread") == "1"}
	if tq.Op != "" && tq.Service == "" {
		return nil, bad("op needs a service")
	}
	if tq.Limit, err = intParam(r, "limit", 50); err != nil {
		return nil, err
	}
	lo, err := intParam(r, "min_ms", 0)
	if err != nil {
		return nil, err
	}
	hi, err := intParam(r, "max_ms", 0)
	if err != nil {
		return nil, err
	}
	tq.MinDurationNS, tq.MaxDurationNS = int64(lo)*1e6, int64(hi)*1e6
	if tq.BeforeNS, err = cursor(r); err != nil {
		return nil, err
	}
	return listOf("traces")(s.Store.SearchTraces(r.Context(), tq))
}

func listOf(key string) func(v []store.TraceSummary, err error) (any, error) {
	return func(v []store.TraceSummary, err error) (any, error) { return map[string]any{key: nonNil(v)}, err }
}

type traceSpan struct {
	*model.Span
	Depth      int     `json:"depth"`
	OffsetMS   float64 `json:"offset_ms"`
	DurationMS float64 `json:"duration_ms"`
	SelfMS     float64 `json:"self_ms"`
	CriticalMS float64 `json:"critical_ms"`
	SkewMS     float64 `json:"skew_ms,omitempty"`
	Orphan     bool    `json:"orphan,omitempty"`
	Children   int     `json:"children"`
}

type segment struct {
	SpanID  model.SpanID `json:"span_id"`
	StartMS float64      `json:"start_ms"`
	EndMS   float64      `json:"end_ms"`
}

type serviceTime struct {
	Service    string  `json:"service"`
	Spans      int     `json:"spans"`
	Errors     int     `json:"errors"`
	SelfMS     float64 `json:"self_ms"`
	CriticalMS float64 `json:"critical_ms"`
	Share      float64 `json:"share"`
}

type repeated struct {
	ParentID  model.SpanID `json:"parent_id"`
	Service   string       `json:"service"`
	Statement string       `json:"statement"`
	Count     int          `json:"count"`
	TotalMS   float64      `json:"total_ms"`
}

func (s *Server) trace(r *http.Request) (any, error) {
	id, err := model.ParseTraceID(r.PathValue("id"))
	if err != nil {
		return nil, bad("a trace id has 32 hexadecimal digits")
	}
	spans, err := s.Store.Trace(r.Context(), id)
	if err != nil {
		return nil, err
	}
	logs, err := s.Store.Logs(r.Context(), store.LogQuery{TraceID: id, Limit: 500})
	if err != nil {
		return nil, err
	}
	slices.Reverse(logs)
	return map[string]any{"trace": buildTrace(spans), "logs": nonNil(logs)}, nil
}

func buildTrace(spans []*model.Span) map[string]any {
	t := tracetree.Build(spans)
	start, end := int64(math.MaxInt64), int64(0)
	for _, n := range t.Nodes {
		start, end = min(start, n.Start), max(end, n.End)
	}
	root := t.Root()
	rel := func(ns int64) float64 { return ms(ns - start) }
	out := make([]traceSpan, 0, len(t.Nodes))
	by := map[string]*serviceTime{}
	type key struct {
		parent model.SpanID
		hash   string
	}
	reps := map[key]*repeated{}
	var order []key
	for _, n := range t.Nodes {
		out = append(out, traceSpan{Span: n.Span, Depth: n.Depth, OffsetMS: rel(n.Start), DurationMS: ms(n.End - n.Start), SelfMS: ms(n.SelfNS),
			CriticalMS: ms(n.CriticalNS), SkewMS: ms(n.SkewNS), Orphan: n.Orphan, Children: len(n.Children)})
		st := by[n.Span.Service]
		if st == nil {
			st = &serviceTime{Service: n.Span.Service}
			by[n.Span.Service] = st
		}
		st.Spans++
		if n.Span.Error {
			st.Errors++
		}
		st.SelfMS += ms(n.SelfNS)
		st.CriticalMS += ms(n.CriticalNS)
		if n.Span.DBHash != "" && !n.Span.ParentID.IsZero() {
			k := key{n.Span.ParentID, n.Span.DBHash}
			if reps[k] == nil {
				reps[k] = &repeated{ParentID: k.parent, Service: n.Span.Service, Statement: n.Span.DBStatement}
				order = append(order, k)
			}
			reps[k].Count++
			reps[k].TotalMS += ms(n.End - n.Start)
		}
	}
	services := []*serviceTime{}
	total := max(ms(root.End-root.Start), 1e-9)
	for _, v := range by {
		v.Share = v.CriticalMS / total
		services = append(services, v)
	}
	slices.SortFunc(services, func(a, b *serviceTime) int {
		return cmp.Or(cmp.Compare(b.CriticalMS, a.CriticalMS), cmp.Compare(b.SelfMS, a.SelfMS), cmp.Compare(a.Service, b.Service))
	})
	segs := []segment{}
	for _, c := range t.Critical {
		segs = append(segs, segment{c.Node.Span.SpanID, rel(c.Start), rel(c.End)})
	}
	loops := []*repeated{}
	for _, k := range order {
		if reps[k].Count >= 5 {
			loops = append(loops, reps[k])
		}
	}
	return map[string]any{"trace_id": root.Span.TraceID, "start": ms(start), "duration_ms": ms(end - start), "root_duration_ms": ms(root.End - root.Start),
		"complete": root.Span.ParentID.IsZero(), "spans": out, "critical_path": segs, "services": services, "repeated_queries": loops}
}

func (s *Server) serviceMap(r *http.Request) (any, error) {
	from, to, _, err := s.window(r)
	if err != nil {
		return nil, err
	}
	nodes, err := s.redTable(r, store.RollupEndpoint, "", false)
	if err != nil {
		return nil, err
	}
	rows, err := s.Store.Rollups(r.Context(), store.RollupQuery{Kind: store.RollupEdge, From: from, To: to})
	if err != nil {
		return nil, err
	}
	type edge struct {
		red
		Protocol string `json:"protocol"`
		Target   string `json:"target"`
	}
	type node struct {
		red
		Kind string `json:"kind"`
	}
	out, seen := []node{}, map[string]bool{}
	for _, n := range nodes {
		n.Spark = nil
		out = append(out, node{n, "service"})
		seen[n.Service] = true
	}
	edges := []edge{}
	for i := range rows {
		x := toRED(&rows[i], float64(to-from)/1e9)
		x.Op = ""
		edges = append(edges, edge{x, rows[i].K3, rows[i].K2})
		kind := map[string]string{"db": "database", "external": "external"}[rows[i].K3]
		if kind == "" {
			kind = "service"
		}
		for _, name := range []struct{ n, k string }{{rows[i].K1, "service"}, {rows[i].K2, kind}} {
			if !seen[name.n] {
				seen[name.n] = true
				out = append(out, node{red{Service: name.n}, name.k})
			}
		}
	}
	return map[string]any{"nodes": out, "edges": edges}, nil
}

func (s *Server) queries(r *http.Request) (any, error) {
	rows, err := s.redTable(r, store.RollupDB, r.URL.Query().Get("service"), true)
	if err != nil {
		return nil, err
	}
	hashes := make([]string, len(rows))
	for i := range rows {
		hashes[i] = rows[i].Op
	}
	st, err := s.Store.Statements(r.Context(), hashes)
	if err != nil {
		return nil, err
	}
	type query struct {
		red
		Hash      string  `json:"hash"`
		Statement string  `json:"statement"`
		System    string  `json:"system"`
		TotalMS   float64 `json:"total_ms"`
	}
	totals, err := s.dbTotals(r)
	if err != nil {
		return nil, err
	}
	out := []query{}
	for _, x := range rows {
		q := query{red: x, Hash: x.Op, Statement: st[x.Op].Text, System: st[x.Op].System, TotalMS: totals[[2]string{x.Service, x.Op}]}
		q.Op = st[q.Hash].Op
		out = append(out, q)
	}
	slices.SortFunc(out, func(a, b query) int { return cmp.Compare(b.TotalMS, a.TotalMS) })
	return map[string]any{"queries": out}, nil
}

func (s *Server) dbTotals(r *http.Request) (map[[2]string]float64, error) {
	from, to, _, err := s.window(r)
	if err != nil {
		return nil, err
	}
	rows, err := s.Store.Rollups(r.Context(), store.RollupQuery{Kind: store.RollupDB, From: from, To: to, K1: r.URL.Query().Get("service")})
	out := map[[2]string]float64{}
	for _, x := range rows {
		out[[2]string{x.K1, x.K2}] = x.SumNS / 1e6
	}
	return out, err
}

func (s *Server) nplusone(r *http.Request) (any, error) {
	from, _, _, err := s.window(r)
	if err != nil {
		return nil, err
	}
	v, err := s.Store.NPlusOnes(r.Context(), r.URL.Query().Get("service"), from)
	return map[string]any{"findings": nonNil(v)}, err
}

func (s *Server) errorGroups(r *http.Request) (any, error) {
	from, to, step, err := s.window(r)
	if err != nil {
		return nil, err
	}
	q := r.URL.Query()
	gs, err := s.Store.Errors(r.Context(), q.Get("service"), q.Get("status"), from, 200)
	if err != nil {
		return nil, err
	}
	rows, err := s.Store.Rollups(r.Context(), store.RollupQuery{Kind: store.RollupError, From: from, To: to, Step: step, K1: q.Get("service")})
	if err != nil {
		return nil, err
	}
	type bucket struct {
		T     float64 `json:"t"`
		Count uint64  `json:"count"`
	}
	series := map[string][]bucket{}
	for _, x := range rows {
		series[x.K2] = append(series[x.K2], bucket{ms(x.Bucket), x.Count})
	}
	type group struct {
		store.ErrorGroup
		InRange uint64   `json:"in_range"`
		Spark   []bucket `json:"spark"`
	}
	out := []group{}
	for _, g := range gs {
		x := group{ErrorGroup: g, Spark: nonNil(series[g.Fingerprint])}
		for _, b := range x.Spark {
			x.InRange += b.Count
		}
		out = append(out, x)
	}
	return map[string]any{"errors": out, "from": ms(from), "to": ms(to), "step": ms(step)}, nil
}

func (s *Server) errorGroup(r *http.Request) (any, error) {
	return wrap("error")(s.Store.Error(r.Context(), r.PathValue("id")))
}

func decode(r *http.Request, v any) error {
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return bad("malformed request body")
	}
	return nil
}

func (s *Server) patchError(r *http.Request) (any, error) {
	var in struct {
		Status string `json:"status"`
	}
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	if in.Status != "open" && in.Status != "resolved" && in.Status != "ignored" {
		return nil, bad("status must be open, resolved or ignored")
	}
	if err := s.Store.SetErrorStatus(r.Context(), r.PathValue("id"), in.Status, time.Now().UnixNano()); err != nil {
		return nil, err
	}
	return s.errorGroup(r)
}

func (s *Server) logs(r *http.Request) (any, error) {
	lq, _, err := s.logQuery(r)
	if err != nil {
		return nil, err
	}
	if lq.Limit, err = intParam(r, "limit", 200); err != nil {
		return nil, err
	}
	if lq.BeforeNS, err = cursor(r); err != nil {
		return nil, err
	}
	v, err := s.Store.Logs(r.Context(), lq)
	return map[string]any{"logs": nonNil(v)}, err
}

// cursor reads ?before=, the start in nanoseconds of the oldest row that the
// client already has. Rows come newest first.
func cursor(r *http.Request) (int64, error) {
	v := r.URL.Query().Get("before")
	if v == "" {
		return 0, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n <= 0 {
		return 0, bad("before must be a unix time in nanoseconds")
	}
	return n, nil
}

func (s *Server) metricNames(r *http.Request) (any, error) {
	v, err := s.Store.Metrics(r.Context(), r.URL.Query().Get("service"))
	return map[string]any{"metrics": nonNil(v)}, err
}

func (s *Server) metricQuery(r *http.Request) (any, error) {
	from, to, step, err := s.window(r)
	if err != nil {
		return nil, err
	}
	q := r.URL.Query()
	if q.Get("name") == "" {
		return nil, bad("name is required")
	}
	v, err := s.Store.MetricSeries(r.Context(), store.MetricQuery{Name: q.Get("name"), Service: q.Get("service"), Host: q.Get("host"), From: from, To: to, Step: step})
	return map[string]any{"from": ms(from), "to": ms(to), "step": ms(step), "series": msBuckets(v)}, err
}

func msBuckets(in []store.MetricSeries) []store.MetricSeries {
	for i := range in {
		for j := range in[i].Points {
			in[i].Points[j].Bucket /= 1e6
		}
	}
	return nonNil(in)
}

// hosts gathers the CPU and memory series of machines and processes.
func (s *Server) hosts(r *http.Request) (any, error) {
	from, to, step, err := s.window(r)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"from": ms(from), "to": ms(to), "step": ms(step)}
	for key, name := range map[string]string{"system_cpu": "system.cpu.utilization", "system_memory": "system.memory.utilization",
		"process_cpu": "process.cpu.utilization", "process_memory": "process.memory.usage"} {
		v, err := s.Store.MetricSeries(r.Context(), store.MetricQuery{Name: name, From: from, To: to, Step: step})
		if err != nil {
			return nil, err
		}
		out[key] = msBuckets(v)
	}
	return out, nil
}

// rootCause compares the last ?range with the period before it, or with an
// explicit baseline given in unix milliseconds.
func (s *Server) rootCause(r *http.Request) (any, error) {
	from, to, _, err := s.window(r)
	if err != nil {
		return nil, err
	}
	q := r.URL.Query()
	if q.Get("service") == "" || q.Get("op") == "" {
		return nil, bad("service and op are required")
	}
	base := rootcause.Window{From: from - (to - from), To: from}
	bf, err := intParam(r, "baseline_from", 0)
	if err != nil {
		return nil, err
	}
	bt, err := intParam(r, "baseline_to", 0)
	if err != nil {
		return nil, err
	}
	if bf > 0 || bt > 0 {
		if bt <= bf || int64(bt) > math.MaxInt64/1_000_000 {
			return nil, bad("baseline_from must be before baseline_to")
		}
		base = rootcause.Window{From: int64(bf) * 1e6, To: int64(bt) * 1e6}
	}
	times, err := s.DB.AlertTimes(base.From, base.To)
	if err != nil {
		return nil, err
	}
	var earlier []rootcause.Window
	for _, w := range times {
		earlier = append(earlier, rootcause.Window{From: w[0], To: w[1]})
	}
	return wrap("result")(rootcause.Analyze(r.Context(), s.Store, rootcause.Request{Service: q.Get("service"), Op: q.Get("op"),
		Current: rootcause.Window{From: from, To: to}, Baseline: base, Exclude: earlier}))
}

// explain puts a stored alert analysis into words. The client sends only an
// alert ID, so it cannot use the model for text of its own.
func (s *Server) explain(r *http.Request) (any, error) {
	var in struct {
		AlertID int64 `json:"alert_id"`
	}
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	a, err := s.DB.Alert(in.AlertID)
	if err != nil {
		return nil, err
	}
	if a.RootCause == nil {
		return nil, &httpError{http.StatusConflict, "this alert has no root-cause analysis"}
	}
	return s.Explain.Explain(r.Context(), a.RootCause), nil
}

func (s *Server) alerts(r *http.Request) (any, error) {
	var states []string
	if v := r.URL.Query().Get("state"); v != "" {
		if v != control.StatePending && v != control.StateFiring && v != control.StateResolved {
			return nil, bad("state must be pending, firing or resolved")
		}
		states = []string{v}
	}
	return wrap("alerts")(s.DB.Alerts(states, 200))
}

func pathID(r *http.Request) (int64, error) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		return 0, store.ErrNotFound
	}
	return id, nil
}

func (s *Server) alert(r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	a, err := s.DB.Alert(id)
	if err != nil {
		return nil, err
	}
	d, err := s.DB.AlertDeliveries(id)
	return map[string]any{"alert": a, "deliveries": d}, err
}

func (s *Server) saveRule(r *http.Request) (any, error) {
	var in control.Rule
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	in.ID = 0
	if r.Method == http.MethodPut {
		id, err := pathID(r)
		if err != nil {
			return nil, err
		}
		in.ID = id
	}
	return wrap("rule")(s.DB.SaveRule(in))
}

func (s *Server) deleteRule(r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, s.DB.DeleteRule(id)
}

func (s *Server) addKey(r *http.Request) (any, error) {
	var in struct{ Name, Scope string }
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	secret := "tf_" + in.Scope + "_" + control.NewSecret()
	k, err := s.DB.AddKey(strings.TrimSpace(in.Name), in.Scope, secret)
	return map[string]any{"key": k, "secret": secret}, err // shown once and never again
}

func (s *Server) deleteKey(r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, s.DB.DeleteKey(id)
}

func (s *Server) saveUser(r *http.Request) (any, error) {
	var in struct{ Name, Password, Role string }
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	if in.Name == userOf(r).Name && in.Role != "admin" {
		return nil, bad("you cannot remove your own admin role")
	}
	return map[string]bool{"ok": true}, s.DB.SetUser(strings.TrimSpace(in.Name), in.Password, in.Role)
}

func (s *Server) deleteUser(r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	if id == userOf(r).ID {
		return nil, bad("you cannot delete yourself")
	}
	return map[string]bool{"ok": true}, s.DB.DeleteUser(id)
}

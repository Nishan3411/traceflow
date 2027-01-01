// Package rootcause compares slow requests with earlier normal ones and ranks
// what contributed most to the change.
//
// The method rests on one property of the critical path: its segments partition
// the request exactly. If c(k) is the mean critical-path time of operation k,
// the change in mean latency equals the sum over k of c_current(k) minus
// c_baseline(k). Each operation therefore gets a share of the change, and the
// shares add up to 100%, with nothing unexplained and nothing counted twice.
// Comparing raw span durations has no such property: when a leaf slows down,
// every ancestor appears to slow down with it.
//
// The result is an association in time. It shows where the extra time was
// spent, which is not always why, so the wording stays at "likely".
package rootcause

import (
	"cmp"
	"context"
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/store"
	"github.com/Nishan3411/traceflow/internal/tracetree"
)

type Window struct {
	From int64 `json:"from_ns"`
	To   int64 `json:"to_ns"`
}

type Request struct {
	Service  string `json:"service"`
	Op       string `json:"op"`
	Current  Window `json:"current"`
	Baseline Window `json:"baseline"`
	Samples  int    `json:"-"` // traces per window, default 80
	// Exclude lists times that are not normal, such as those of earlier alerts.
	// Requests that ran then are kept out of the baseline.
	Exclude []Window `json:"-"`
}

// Contribution is the share of one operation, or of one service, in the change.
type Contribution struct {
	Service    string   `json:"service"`
	Op         string   `json:"op,omitempty"`
	Kind       string   `json:"kind,omitempty"`
	BaselineMS float64  `json:"baseline_ms"` // mean critical-path time per request
	CurrentMS  float64  `json:"current_ms"`
	DeltaMS    float64  `json:"delta_ms"`
	Share      float64  `json:"share"` // of the total change; may be negative
	Separation float64  `json:"separation"`
	CallsBase  float64  `json:"calls_baseline"`
	CallsCur   float64  `json:"calls_current"`
	ErrBase    float64  `json:"error_rate_baseline"`
	ErrCur     float64  `json:"error_rate_current"`
	Evidence   []string `json:"evidence,omitempty"`
}

type Result struct {
	Request
	BaselineTraces int     `json:"baseline_traces"`
	CurrentTraces  int     `json:"current_traces"`
	BaselineMeanMS float64 `json:"baseline_mean_ms"`
	CurrentMeanMS  float64 `json:"current_mean_ms"`
	BaselineP50MS  float64 `json:"baseline_p50_ms"`
	CurrentP50MS   float64 `json:"current_p50_ms"`
	DeltaMS        float64 `json:"delta_ms"`

	Services   []Contribution `json:"services"`
	Operations []Contribution `json:"operations"`

	Confidence string   `json:"confidence"` // strong, moderate, weak, none
	Verdict    string   `json:"verdict"`
	Caveats    []string `json:"caveats"`
	Exemplars  []string `json:"exemplar_traces"` // slowest current traces
}

type opKey struct{ service, op, kind string }

// profile holds one request: critical time, calls and errors per operation.
type profile struct {
	totalMS float64
	crit    map[opKey]float64
	calls   map[opKey]int
	errs    map[opKey]int
	trace   model.TraceID
	partial bool
}

const minTraces = 5

func Analyze(ctx context.Context, st store.Store, req Request) (*Result, error) {
	if req.Samples <= 0 {
		req.Samples = 80
	}
	res := &Result{Request: req}
	base, left, err := profiles(ctx, st, req, req.Baseline, req.Exclude)
	if err != nil {
		return nil, err
	}
	cur, _, err := profiles(ctx, st, req, req.Current, nil)
	if err != nil {
		return nil, err
	}
	rank(res, base, cur)
	if left {
		res.Caveats = append(res.Caveats, "Requests from the time of earlier alerts are left out of the baseline.")
	}
	return res, nil
}

// profiles samples requests that finished inside the window. The index is on
// start time, so the scan begins earlier by the longest request seen. Requests
// that overlap skip are left out, unless too few would remain; the second
// result says whether any were.
func profiles(ctx context.Context, st store.Store, req Request, w Window, skip []Window) ([]*profile, bool, error) {
	slack := int64(30 * time.Second)
	rs, err := st.Rollups(ctx, store.RollupQuery{Kind: store.RollupEndpoint, K1: req.Service, K2: req.Op, From: w.From, To: w.To})
	if err != nil {
		return nil, false, err
	}
	for _, r := range rs {
		slack = max(slack, r.MaxNS)
	}
	entries, err := st.Entries(ctx, req.Service, req.Op, w.From-slack, w.To, 4*req.Samples)
	if err != nil {
		return nil, false, err
	}
	entries = slices.DeleteFunc(entries, func(e store.EntryRef) bool {
		end := e.StartNS + e.DurationNS
		return end < w.From || end >= w.To
	})
	left := false
	if calm := slices.DeleteFunc(slices.Clone(entries), func(e store.EntryRef) bool {
		return slices.ContainsFunc(skip, func(x Window) bool { return e.StartNS < x.To && e.StartNS+e.DurationNS >= x.From })
	}); len(calm) >= minTraces {
		left, entries = len(calm) < len(entries), calm
	}
	if n := len(entries); n > req.Samples { // keep an even spread over the window
		kept := make([]store.EntryRef, 0, req.Samples)
		for i := range req.Samples {
			kept = append(kept, entries[i*n/req.Samples])
		}
		entries = kept
	}
	var out []*profile
	for _, e := range entries {
		spans, err := st.Trace(ctx, e.TraceID)
		if err == store.ErrNotFound {
			continue // expired between the two reads
		}
		if err != nil {
			return nil, false, err
		}
		if p := profileOf(spans, e); p != nil {
			out = append(out, p)
		}
	}
	return out, left, nil
}

func profileOf(spans []*model.Span, e store.EntryRef) *profile {
	tree := tracetree.Build(spans)
	n := tree.Node(e.SpanID)
	if n == nil {
		return nil
	}
	p := &profile{totalMS: float64(n.End-n.Start) / 1e6, crit: map[opKey]float64{}, calls: map[opKey]int{}, errs: map[opKey]int{}, trace: e.TraceID}
	for _, s := range tracetree.CriticalPath(n) {
		p.crit[keyOf(s.Node)] += float64(s.End-s.Start) / 1e6
	}
	walk(n, func(c *tracetree.Node) {
		k := keyOf(c)
		p.calls[k]++
		if c.Span.Error {
			p.errs[k]++
		}
	})
	return p
}

func walk(n *tracetree.Node, f func(*tracetree.Node)) {
	stack := []*tracetree.Node{n}
	for len(stack) > 0 {
		c := stack[len(stack)-1]
		stack = append(stack[:len(stack)-1], c.Children...)
		f(c)
	}
}

func keyOf(n *tracetree.Node) opKey {
	kind := n.Span.Kind.String()
	switch {
	case n.Span.DBSystem != "":
		kind = "database"
	case n.Span.Kind == model.KindClient && len(n.Children) == 0:
		kind = "external call" // or a callee that sends no telemetry
	case n.Span.Kind == model.KindClient:
		kind = "network" // client time not covered by the server span
	}
	return opKey{n.Span.Service, n.Span.Op, kind}
}

func rank(res *Result, base, cur []*profile) {
	res.BaselineTraces, res.CurrentTraces = len(base), len(cur)
	total := func(p *profile) float64 { return p.totalMS }
	res.BaselineMeanMS, res.CurrentMeanMS = mean(base, total), mean(cur, total)
	res.BaselineP50MS, res.CurrentP50MS = p50(base, total), p50(cur, total)
	res.DeltaMS = res.CurrentMeanMS - res.BaselineMeanMS
	res.Caveats = []string{"Timing evidence shows where the extra time was spent. It does not prove why."}

	slow := slices.Clone(cur)
	slices.SortFunc(slow, func(a, b *profile) int { return cmp.Compare(b.totalMS, a.totalMS) })
	for _, p := range slow[:min(3, len(slow))] {
		res.Exemplars = append(res.Exemplars, p.trace.String())
	}

	res.Operations = contributions(base, cur, res.DeltaMS, func(k opKey) opKey { return k })
	res.Services = contributions(base, cur, res.DeltaMS, func(k opKey) opKey { return opKey{service: k.service} })
	conclude(res)
}

func contributions(base, cur []*profile, delta float64, group func(opKey) opKey) []Contribution {
	keys := map[opKey]bool{}
	fold := func(ps []*profile) []map[opKey]float64 {
		out := make([]map[opKey]float64, len(ps))
		for i, p := range ps {
			out[i] = map[opKey]float64{}
			for k := range p.calls { // includes operations off the critical path
				out[i][group(k)] += p.crit[k]
				keys[group(k)] = true
			}
		}
		return out
	}
	b, c := fold(base), fold(cur)
	perReq := func(ps []*profile, k opKey) (calls, errRate float64) {
		var n, e int
		for _, p := range ps {
			for kk, v := range p.calls {
				if group(kk) == k {
					n += v
					e += p.errs[kk]
				}
			}
		}
		return float64(n) / float64(max(len(ps), 1)), float64(e) / float64(max(n, 1))
	}
	var out []Contribution
	for k := range keys {
		column := func(rows []map[opKey]float64) []float64 {
			xs := make([]float64, len(rows))
			for i, r := range rows {
				xs[i] = r[k]
			}
			return xs
		}
		xb, xc := column(b), column(c)
		x := Contribution{Service: k.service, Op: k.op, Kind: k.kind, BaselineMS: avg(xb), CurrentMS: avg(xc), Separation: superiority(xb, xc)}
		x.DeltaMS = x.CurrentMS - x.BaselineMS
		if delta != 0 {
			x.Share = x.DeltaMS / delta
		}
		x.CallsBase, x.ErrBase = perReq(base, k)
		x.CallsCur, x.ErrCur = perReq(cur, k)
		x.Evidence = evidence(x)
		out = append(out, x)
	}
	sign := 1.0
	if delta < 0 {
		sign = -1
	}
	slices.SortFunc(out, func(a, b Contribution) int {
		return cmp.Or(cmp.Compare(sign*b.DeltaMS, sign*a.DeltaMS), cmp.Compare(a.Service, b.Service), cmp.Compare(a.Op, b.Op))
	})
	return out
}

func evidence(x Contribution) []string {
	var e []string
	e = append(e, fmt.Sprintf("critical-path time went from %s to %s per request", Dur(x.BaselineMS), Dur(x.CurrentMS)))
	if x.Separation >= .8 {
		e = append(e, fmt.Sprintf("a recent request spent more time here than a baseline request in %.0f%% of pairings", 100*x.Separation))
	}
	if x.CallsBase > 0 && x.CallsCur/x.CallsBase >= 1.5 {
		e = append(e, fmt.Sprintf("calls per request rose from %.1f to %.1f, which points to retries or a loop", x.CallsBase, x.CallsCur))
	} else if x.CallsBase == 0 && x.CallsCur > 0 {
		e = append(e, "this work did not appear in any baseline request")
	}
	if x.ErrCur-x.ErrBase >= .05 {
		e = append(e, fmt.Sprintf("its error rate rose from %.0f%% to %.0f%%", 100*x.ErrBase, 100*x.ErrCur))
	}
	return e
}

func conclude(r *Result) {
	r.Confidence = "none"
	if n := min(r.BaselineTraces, r.CurrentTraces); n < minTraces {
		r.Verdict = fmt.Sprintf("Not enough traces to compare: %d baseline and %d current, at least %d of each are needed.", r.BaselineTraces, r.CurrentTraces, minTraces)
		return
	}
	if math.Abs(r.DeltaMS) < 1 || math.Abs(r.DeltaMS) < .1*r.BaselineMeanMS {
		r.Verdict = fmt.Sprintf("No meaningful latency change: mean %s against %s in the baseline.", Dur(r.CurrentMeanMS), Dur(r.BaselineMeanMS))
		return
	}
	top := r.Services[0]
	op := r.Operations[0]
	for _, o := range r.Operations { // the leading operation inside the leading service
		if o.Service == top.Service {
			op = o
			break
		}
	}
	sep := top.Separation
	verb := "slower"
	if r.DeltaMS < 0 {
		sep, verb = 1-sep, "faster"
	}
	switch n := min(r.BaselineTraces, r.CurrentTraces); {
	case n >= 20 && top.Share >= .5 && sep >= .9:
		r.Confidence = "strong"
	case n >= 10 && top.Share >= .4 && sep >= .75:
		r.Confidence = "moderate"
	default:
		r.Confidence = "weak"
	}
	r.Verdict = fmt.Sprintf("%s is the most likely contributor, with %.0f%% of the change. On average %s is %s %s (%s before, %s now), and %s of that falls in %q.",
		top.Service, 100*top.Share, r.Op, Dur(math.Abs(r.DeltaMS)), verb, Dur(r.BaselineMeanMS), Dur(r.CurrentMeanMS), Dur(math.Abs(op.DeltaMS)), op.Op)
	if r.Confidence == "weak" {
		r.Caveats = append(r.Caveats, "The signal is weak: few traces, or the change is spread over several services.")
	}
	if op.Kind == "external call" {
		r.Caveats = append(r.Caveats, "The leading operation is a call to something that sends no traces, so the reason lies beyond what TraceFlow can see.")
	}
}

// superiority is the probability that a random current value exceeds a random
// baseline value, with ties counting half: the Mann-Whitney U statistic over
// n*m. It is 0.5 when nothing changed, and one extreme trace cannot move it far.
func superiority(base, cur []float64) float64 {
	if len(base) == 0 || len(cur) == 0 {
		return .5
	}
	b := slices.Clone(base)
	slices.Sort(b)
	var u float64
	for _, x := range cur {
		lo, _ := slices.BinarySearch(b, x)
		hi, _ := slices.BinarySearchFunc(b, x, func(e, t float64) int {
			if e <= t {
				return -1
			}
			return 1
		})
		u += float64(lo) + float64(hi-lo)/2
	}
	return u / float64(len(base)*len(cur))
}

func avg(xs []float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	var s float64
	for _, x := range xs {
		s += x
	}
	return s / float64(len(xs))
}

func column(ps []*profile, f func(*profile) float64) []float64 {
	xs := make([]float64, len(ps))
	for i, p := range ps {
		xs[i] = f(p)
	}
	return xs
}

func mean(ps []*profile, f func(*profile) float64) float64 { return avg(column(ps, f)) }

func p50(ps []*profile, f func(*profile) float64) float64 {
	xs := column(ps, f)
	if len(xs) == 0 {
		return 0
	}
	slices.Sort(xs)
	return xs[(len(xs)-1)/2]
}

// Dur formats milliseconds for people.
func Dur(ms float64) string {
	switch a := math.Abs(ms); {
	case a >= 1000:
		return fmt.Sprintf("%.2f s", ms/1000)
	case a >= 10:
		return fmt.Sprintf("%.0f ms", ms)
	default:
		return fmt.Sprintf("%.1f ms", ms)
	}
}

// Package alert evaluates rules against stored telemetry and drives each alert
// through pending, firing and resolved.
package alert

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Nishan3411/traceflow/internal/anomaly"
	"github.com/Nishan3411/traceflow/internal/control"
	"github.com/Nishan3411/traceflow/internal/rootcause"
	"github.com/Nishan3411/traceflow/internal/store"
	"github.com/Nishan3411/traceflow/internal/telemetry"
)

type Options struct {
	Every    time.Duration // how often rules are evaluated
	Settle   time.Duration // wait after a bucket closes, for data still in flight
	History  int           // buckets an anomaly rule replays
	Repeat   time.Duration // remind about an alert that keeps firing
	Baseline time.Duration // how far back root-cause analysis looks for normal traces
}

func (o Options) withDefaults() Options {
	if o.Every <= 0 {
		o.Every = 5 * time.Second
	}
	if o.Settle <= 0 {
		o.Settle = 2 * time.Second
	}
	if o.History <= 0 {
		o.History = 360
	}
	if o.Repeat <= 0 {
		o.Repeat = 4 * time.Hour
	}
	if o.Baseline <= 0 {
		o.Baseline = 30 * time.Minute
	}
	return o
}

type Engine struct {
	opt      Options
	st       store.Store
	db       *control.DB
	channels func() []string
	m        *telemetry.Metrics
	log      *slog.Logger
	onChange func(*control.Alert)

	mu    sync.Mutex
	live  map[string]*control.Alert // by fingerprint
	cache map[int64]cached          // anomaly results per rule
}

type cached struct {
	bucket int64
	rule   control.Rule
	out    []sample
}

// sample is the state of one series according to one rule at one moment.
type sample struct {
	service, op, host string
	value, expected   float64
	breach            bool
	onset             int64 // when the data first looked wrong
	summary           string
}

func New(st store.Store, db *control.DB, m *telemetry.Metrics, log *slog.Logger, opt Options, channels func() []string, onChange func(*control.Alert)) (*Engine, error) {
	e := &Engine{opt: opt.withDefaults(), st: st, db: db, channels: channels, m: m, log: log, onChange: onChange,
		live: map[string]*control.Alert{}, cache: map[int64]cached{}}
	open, err := db.Alerts([]string{control.StatePending, control.StateFiring}, 10_000)
	for _, a := range open {
		e.live[a.Fingerprint] = a
	}
	return e, err
}

func (e *Engine) Run(ctx context.Context) {
	t := time.NewTicker(e.opt.Every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			if err := e.Evaluate(ctx, now); err != nil && ctx.Err() == nil {
				e.log.Error("alert evaluation", "error", err)
			}
		}
	}
}

// Evaluate runs every enabled rule once. One failing rule does not stop the
// others, and leaves its own alerts as they are.
func (e *Engine) Evaluate(ctx context.Context, now time.Time) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	rules, err := e.db.Rules()
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	active := map[int64]bool{}
	for _, r := range rules {
		if !r.Enabled {
			continue
		}
		active[r.ID] = true
		var out []sample
		if r.Kind == "anomaly" {
			out, err = e.anomalies(ctx, r, now)
		} else {
			out, err = e.threshold(ctx, r, now)
		}
		e.m.Evaluations.Inc()
		if err != nil {
			e.log.Error("rule failed", "rule", r.Name, "error", err)
			for fp, a := range e.live {
				if a.RuleID == r.ID {
					seen[fp] = true
				}
			}
			continue
		}
		for _, s := range out {
			fp := fmt.Sprintf("%d|%s|%s|%s", r.ID, s.service, s.op, s.host)
			seen[fp] = true
			if err := e.step(ctx, r, fp, s, now); err != nil {
				return err
			}
		}
	}
	// A series that vanished, or whose rule was disabled, counts as clear.
	for fp, a := range e.live {
		if seen[fp] {
			continue
		}
		r := control.Rule{ID: a.RuleID}
		if active[a.RuleID] {
			for _, x := range rules {
				if x.ID == a.RuleID {
					r = x
				}
			}
		}
		if err := e.step(ctx, r, fp, sample{service: a.Service, op: a.Op, host: a.Host, value: a.Value, expected: a.Expected}, now); err != nil {
			return err
		}
	}
	counts := map[string]int{control.StatePending: 0, control.StateFiring: 0}
	for _, a := range e.live {
		counts[a.State]++
	}
	for s, n := range counts {
		e.m.Alerts.WithLabelValues(s).Set(float64(n))
	}
	return nil
}

// step advances the state machine of one series:
//
//	(none) --breach--> pending --held for ForSec--> firing --clear for ResolveSec--> resolved
//	                   pending --clear--> (none)
//
// Clearing has its own delay, so a value that wobbles around the threshold
// produces one alert and not a stream of them.
func (e *Engine) step(ctx context.Context, r control.Rule, fp string, s sample, now time.Time) error {
	a := e.live[fp]
	ns := now.UnixNano()
	if a == nil {
		if !s.breach {
			return nil
		}
		a = &control.Alert{RuleID: r.ID, Rule: r.Name, Kind: r.Kind, Metric: r.Metric, Severity: r.Severity, Fingerprint: fp,
			State: control.StatePending, Service: s.service, Op: s.op, Host: s.host, StartedNS: ns, OnsetNS: s.onset, Peak: s.value}
	}
	prev := *a
	a.UpdatedNS = ns
	event := ""
	if s.breach {
		a.ClearNS = 0
		a.Value, a.Expected, a.Summary = s.value, s.expected, s.summary
		if r.Compare == "<" || r.Metric == "traffic" {
			a.Peak = min(a.Peak, s.value)
		} else {
			a.Peak = max(a.Peak, s.value)
		}
		switch {
		case a.State == control.StatePending && ns-a.StartedNS >= int64(r.ForSec)*1e9:
			a.State, a.FiredNS, a.NotifiedNS, event = control.StateFiring, ns, ns, control.StateFiring
		case a.State == control.StateFiring && ns-a.NotifiedNS >= int64(e.opt.Repeat):
			a.NotifiedNS, event = ns, control.StateFiring
		}
	} else {
		if a.State == control.StatePending {
			delete(e.live, fp)
			if a.ID != 0 {
				return e.db.DropAlert(a.ID)
			}
			return nil
		}
		if a.ClearNS == 0 {
			a.ClearNS = ns
		}
		if ns-a.ClearNS >= int64(r.ResolveSec)*1e9 {
			a.State, a.ResolvedNS, event = control.StateResolved, ns, control.StateResolved
		}
	}
	if a.State == control.StateFiring && s.breach {
		e.explain(ctx, a, now)
	}
	if err := e.db.SaveAlert(a, event, e.channels()); err != nil {
		*a = prev
		return err
	}
	if a.State == control.StateResolved {
		delete(e.live, fp)
	} else {
		e.live[fp] = a
	}
	if event != "" {
		e.log.Info("alert "+a.State, "id", a.ID, "rule", a.Rule, "service", a.Service, "op", a.Op, "summary", a.Summary)
	}
	if e.onChange != nil && (event != "" || prev.State != a.State || prev.RootCause != a.RootCause || prev.ID == 0) {
		c := *a
		e.onChange(&c)
	}
	return nil
}

// explain attaches a root-cause ranking to latency alerts, and refreshes it
// while the evidence is still growing.
func (e *Engine) explain(ctx context.Context, a *control.Alert, now time.Time) {
	switch a.Metric {
	case "latency", "p50", "p95", "p99", "mean":
	default:
		return
	}
	if a.Service == "" || a.Op == "" {
		return
	}
	if rc := a.RootCause; rc != nil {
		stale := now.UnixNano()-rc.Current.To > int64(3*e.opt.Every)
		if rc.Confidence == "strong" || !stale || now.UnixNano()-a.FiredNS > int64(5*time.Minute) {
			return
		}
	}
	// A bucket of distance keeps the first slow requests out of the baseline.
	base := rootcause.Window{From: a.OnsetNS - int64(e.opt.Baseline), To: a.OnsetNS - e.st.BucketNS()}
	var earlier []rootcause.Window
	times, err := e.db.AlertTimes(base.From, base.To)
	for _, w := range times {
		earlier = append(earlier, rootcause.Window{From: w[0], To: w[1]})
	}
	var res *rootcause.Result
	if err == nil {
		res, err = rootcause.Analyze(ctx, e.st, rootcause.Request{Service: a.Service, Op: a.Op,
			Current: rootcause.Window{From: a.OnsetNS, To: now.UnixNano()}, Baseline: base, Exclude: earlier})
	}
	if err != nil {
		e.log.Warn("root-cause analysis", "alert", a.ID, "error", err)
		return
	}
	a.RootCause = res
}

func (e *Engine) threshold(ctx context.Context, r control.Rule, now time.Time) ([]sample, error) {
	to := now.UnixNano()
	from := to - int64(r.WindowSec)*1e9
	breach := func(v float64) bool {
		if r.Compare == "<" {
			return v < r.Threshold
		}
		return v > r.Threshold
	}
	var out []sample
	if !r.OnSpans() {
		series, err := e.st.MetricSeries(ctx, store.MetricQuery{Name: r.Metric, Service: r.Service, From: from, To: to})
		if err != nil {
			return nil, err
		}
		for _, s := range series {
			if len(s.Points) == 0 {
				continue
			}
			p := s.Points[len(s.Points)-1]
			v := p.Avg
			if s.Type == "sum" {
				v = p.Sum / float64(r.WindowSec) // a counter alerts on its rate
			}
			host := s.Host
			if len(s.Attrs) > 0 {
				host = strings.TrimSpace(host + " " + compactAttrs(s.Attrs))
			}
			out = append(out, sample{service: s.Service, host: host, value: v, expected: r.Threshold, breach: breach(v), onset: from,
				summary: fmt.Sprintf("%s is %s, %s the limit of %s, averaged over %ds.", r.Metric, num(v, s.Unit), side(r.Compare), num(r.Threshold, s.Unit), r.WindowSec)})
		}
		return out, nil
	}
	rows, err := e.st.Rollups(ctx, store.RollupQuery{Kind: store.RollupEndpoint, From: from, To: to, K1: r.Service, K2: r.Op})
	if err != nil {
		return nil, err
	}
	for _, x := range rows {
		if x.Count < r.MinCount {
			continue
		}
		v, unit := metricOf(r.Metric, &x, float64(r.WindowSec))
		out = append(out, sample{service: x.K1, op: x.K2, value: v, expected: r.Threshold, breach: breach(v), onset: to - 2*e.st.BucketNS(),
			summary: fmt.Sprintf("%s of %s %s is %s, %s the limit of %s, over %d requests in %ds.", r.Metric, x.K1, x.K2, num(v, unit), side(r.Compare), num(r.Threshold, unit), x.Count, r.WindowSec)})
	}
	return out, nil
}

func side(cmp string) string {
	if cmp == "<" {
		return "below"
	}
	return "above"
}

func compactAttrs(m map[string]any) string {
	var kv []string
	for k, v := range m {
		kv = append(kv, fmt.Sprintf("%s=%v", k, v))
	}
	slices.Sort(kv)
	return strings.Join(kv, ",")
}

func metricOf(m string, x *store.Rollup, window float64) (float64, string) {
	switch m {
	case "p50":
		return x.Sketch.Quantile(.5), "ms"
	case "p95":
		return x.Sketch.Quantile(.95), "ms"
	case "p99":
		return x.Sketch.Quantile(.99), "ms"
	case "mean":
		return x.MeanMS(), "ms"
	case "error_rate":
		return x.ErrorRate(), "1"
	}
	return float64(x.Count) / window, "/s"
}

func num(v float64, unit string) string {
	switch unit {
	case "ms":
		return rootcause.Dur(v)
	case "1":
		return fmt.Sprintf("%.1f%%", v*100)
	case "By":
		return fmt.Sprintf("%.0f MiB", v/(1<<20))
	}
	return strings.TrimSpace(fmt.Sprintf("%.4g %s", v, unit))
}

// Series loads the recent complete buckets of every matching endpoint, with
// empty buckets filled in, ready for the anomaly detector.
func Series(ctx context.Context, st store.Store, service, op string, end int64, buckets int) (map[[2]string][]anomaly.Raw, error) {
	w := st.BucketNS()
	start := end - int64(buckets)*w
	rows, err := st.Rollups(ctx, store.RollupQuery{Kind: store.RollupEndpoint, From: start, To: end, Step: w, K1: service, K2: op})
	if err != nil {
		return nil, err
	}
	out := map[[2]string][]anomaly.Raw{}
	for _, x := range rows {
		k := [2]string{x.K1, x.K2}
		s := out[k]
		if s == nil { // the series starts with its first request
			for t := x.Bucket; t < end; t += w {
				s = append(s, anomaly.Raw{T: t})
			}
			out[k] = s
		}
		s[(x.Bucket-s[0].T)/w] = anomaly.Raw{T: x.Bucket, Count: x.Count, Bad: x.Errors, Sketch: x.Sketch}
	}
	return out, nil
}

func (e *Engine) anomalies(ctx context.Context, r control.Rule, now time.Time) ([]sample, error) {
	w := e.st.BucketNS()
	end := now.UnixNano() - int64(e.opt.Settle)
	end -= end % w
	if c := e.cache[r.ID]; c.bucket == end && c.rule == r {
		return c.out, nil // nothing new until the next bucket closes
	}
	series, err := Series(ctx, e.st, r.Service, r.Op, end, e.opt.History)
	if err != nil {
		return nil, err
	}
	metric := anomaly.Metric(r.Metric)
	var out []sample
	for k, raw := range series {
		vs := anomaly.Judge(anomaly.Default(metric), raw)
		v := vs[len(vs)-1]
		s := sample{service: k[0], op: k[1], value: v.Observed, expected: v.Expected, breach: v.Anomalous}
		if v.Anomalous {
			i := onset(vs)
			s.onset = raw[i].T
			// A bucket too thin to judge repeats no numbers: use the last judged.
			for j := len(vs) - 1; j >= i && !vs[j].Judged; j-- {
				v = vs[max(j-1, 0)]
			}
			s.value, s.expected = v.Observed, v.Expected
			s.summary = describe(k, v, w)
		}
		out = append(out, s)
	}
	e.cache[r.ID] = cached{end, r, out}
	return out, nil
}

// onset walks back to the first outlier of the current episode, tolerating
// single normal buckets inside it.
func onset(vs []anomaly.Verdict) int {
	first := len(vs) - 1
	for i, quiet := len(vs)-1, 0; i >= 0 && quiet < 6; i-- {
		if vs[i].Outlier {
			first, quiet = i, 0
		} else {
			quiet++
		}
	}
	return first
}

func describe(k [2]string, v anomaly.Verdict, bucket int64) string {
	where := k[0] + " " + k[1]
	switch v.Stat {
	case "error_rate":
		return fmt.Sprintf("Error rate of %s is %.1f%%, against %.1f%% normally (score %.1f over %d baseline buckets).", where, 100*v.Observed, 100*v.Expected, v.Score, v.Baseline)
	case "requests":
		return fmt.Sprintf("%s handled %.0f requests in %s, against %.0f normally.", where, v.Observed, time.Duration(bucket), v.Expected)
	}
	return fmt.Sprintf("%s latency of %s is %s, against %s normally (%.1f times; score %.1f over %d baseline buckets).",
		v.Stat, where, rootcause.Dur(v.Observed), rootcause.Dur(v.Expected), v.Observed/max(v.Expected, .01), v.Score, v.Baseline)
}

// Defaults are installed on first start.
func Defaults() []control.Rule {
	return []control.Rule{
		{Name: "Latency anomaly", Enabled: true, Kind: "anomaly", Metric: "latency", ResolveSec: 30, Severity: "critical"},
		{Name: "Error rate anomaly", Enabled: true, Kind: "anomaly", Metric: "error_rate", ResolveSec: 60, Severity: "critical"},
		{Name: "Traffic drop", Enabled: false, Kind: "anomaly", Metric: "traffic", ResolveSec: 60, Severity: "warning"},
		{Name: "Requests failing", Enabled: true, Kind: "threshold", Metric: "error_rate", Compare: ">", Threshold: .25, WindowSec: 60, MinCount: 10, ForSec: 60, ResolveSec: 60, Severity: "critical"},
		{Name: "Host CPU saturated", Enabled: true, Kind: "threshold", Metric: "system.cpu.utilization", Compare: ">", Threshold: .95, WindowSec: 60, ForSec: 300, ResolveSec: 60, Severity: "warning"},
		{Name: "Host memory nearly full", Enabled: true, Kind: "threshold", Metric: "system.memory.utilization", Compare: ">", Threshold: .97, WindowSec: 60, ForSec: 300, ResolveSec: 60, Severity: "warning"},
	}
}

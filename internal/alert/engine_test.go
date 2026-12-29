package alert

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Nishan3411/traceflow/internal/control"
	"github.com/Nishan3411/traceflow/internal/fakes"
	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/notify"
	"github.com/Nishan3411/traceflow/internal/store"
	"github.com/Nishan3411/traceflow/internal/store/sqlite"
	"github.com/Nishan3411/traceflow/internal/telemetry"
)

var (
	bg    = context.Background()
	quiet = slog.New(slog.NewTextHandler(io.Discard, nil))
	start = time.Unix(1_770_000_000, 0)
)

type rig struct {
	t      *testing.T
	st     *sqlite.Store
	db     *control.DB
	dbPath string
	e      *Engine
	n      int
	now    time.Time
	events []string
}

func newRig(t *testing.T, rules ...control.Rule) *rig {
	t.Helper()
	dir := t.TempDir()
	st, err := sqlite.Open(sqlite.Options{Path: filepath.Join(dir, "t.db")})
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{t: t, st: st, dbPath: filepath.Join(dir, "c.db"), now: start}
	if r.db, err = control.Open(r.dbPath); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close(); r.db.Close() })
	for _, x := range rules {
		if _, err := r.db.SaveRule(x); err != nil {
			t.Fatal(err)
		}
	}
	r.engine()
	return r
}

func (r *rig) engine() {
	var err error
	r.e, err = New(r.st, r.db, telemetry.New(), quiet, Options{}, func() []string { return []string{"webhook"} },
		func(a *control.Alert) { r.events = append(r.events, a.State) })
	if err != nil {
		r.t.Fatal(err)
	}
}

// run advances the clock in 5 s steps, sending perStep requests in each: a
// gateway call that spends latency in payment.
func (r *rig) run(d time.Duration, perStep int, latency time.Duration, failing bool) {
	r.t.Helper()
	for end := r.now.Add(d); r.now.Before(end); r.now = r.now.Add(5 * time.Second) {
		b := &store.Batch{}
		for i := range perStep {
			r.n++
			var tid model.TraceID
			binary.BigEndian.PutUint64(tid[8:], uint64(r.n))
			fin := r.now.Add(time.Duration(i) * time.Millisecond).UnixNano()
			mk := func(id, parent byte, svc, op string, kind model.SpanKind, pad int64) *model.Span {
				s := &model.Span{TraceID: tid, SpanID: model.SpanID{id}, Service: svc, Op: op, Kind: kind, DurationNS: int64(latency) - pad, StartNS: fin - int64(latency) + pad/2}
				if parent != 0 {
					s.ParentID = model.SpanID{parent}
				}
				return s
			}
			root := mk(1, 0, "gateway", "POST /orders", model.KindServer, 0)
			root.Error = failing
			b.Spans = append(b.Spans, root, mk(2, 1, "gateway", "call", model.KindClient, 2e6), mk(3, 2, "payment", "charge", model.KindInternal, 4e6))
		}
		if _, err := r.st.Write(bg, b); err != nil {
			r.t.Fatal(err)
		}
		if err := r.e.Evaluate(bg, r.now); err != nil {
			r.t.Fatal(err)
		}
	}
}

func (r *rig) alerts() []*control.Alert {
	r.t.Helper()
	as, err := r.db.Alerts(nil, 100)
	if err != nil {
		r.t.Fatal(err)
	}
	return as
}

var latencyRule = control.Rule{Name: "Latency anomaly", Enabled: true, Kind: "anomaly", Metric: "latency", ResolveSec: 30, Severity: "critical"}

func TestAnomalyLifecycleWithRootCause(t *testing.T) {
	r := newRig(t, latencyRule)
	r.run(5*time.Minute, 8, 200*time.Millisecond, false)
	if n := len(r.alerts()); n != 0 {
		t.Fatalf("%d alerts during normal traffic", n)
	}
	r.run(2*time.Minute, 8, 8*time.Second, false)
	as := r.alerts()
	if len(as) != 1 || as[0].State != control.StateFiring {
		t.Fatalf("%+v", as)
	}
	a := as[0]
	if a.Service != "gateway" || a.Expected > 250 || a.Value < 7000 {
		t.Fatalf("%+v", a)
	}
	if off := a.OnsetNS - start.Add(5*time.Minute).UnixNano(); off < -1e10 || off > 1e10 {
		t.Fatalf("onset is off by %s", time.Duration(off))
	}
	if d := time.Duration(a.FiredNS - a.OnsetNS); d > 45*time.Second {
		t.Fatalf("took %s to fire", d)
	}
	if rc := a.RootCause; rc == nil || rc.Services[0].Service != "payment" || rc.Confidence != "strong" {
		t.Fatalf("root cause %+v", a.RootCause)
	}
	r.run(3*time.Minute, 8, 200*time.Millisecond, false)
	if a := r.alerts()[0]; a.State != control.StateResolved || a.ResolvedNS == 0 {
		t.Fatalf("%+v", a)
	}
	ds, _ := r.db.AlertDeliveries(a.ID)
	if len(ds) != 2 || ds[0].Event != "firing" || ds[1].Event != "resolved" {
		t.Fatalf("exactly one firing and one resolved notification expected: %+v", ds)
	}
}

var errRule = control.Rule{Name: "Failing", Enabled: true, Kind: "threshold", Metric: "error_rate", Compare: ">", Threshold: .5, WindowSec: 10, MinCount: 3, ForSec: 30, ResolveSec: 20, Severity: "warning"}

func TestForDurationSuppressesBlips(t *testing.T) {
	r := newRig(t, errRule)
	r.run(time.Minute, 5, time.Millisecond, false)
	r.run(15*time.Second, 5, time.Millisecond, true) // shorter than ForSec
	r.run(time.Minute, 5, time.Millisecond, false)
	if n := len(r.alerts()); n != 0 {
		t.Fatalf("%d alerts for a blip", n)
	}
	r.run(time.Minute, 5, time.Millisecond, true)
	if as := r.alerts(); len(as) != 1 || as[0].State != control.StateFiring {
		t.Fatalf("%+v", as)
	}
}

func TestFlappingIsOneAlert(t *testing.T) {
	r := newRig(t, errRule)
	r.run(time.Minute, 5, time.Millisecond, true)
	for range 5 { // clears for less than ResolveSec each time
		r.run(10*time.Second, 5, time.Millisecond, false)
		r.run(20*time.Second, 5, time.Millisecond, true)
	}
	if as := r.alerts(); len(as) != 1 || as[0].State != control.StateFiring {
		t.Fatalf("%+v", as)
	}
	if ds, _ := r.db.AlertDeliveries(r.alerts()[0].ID); len(ds) != 1 {
		t.Fatalf("%d notifications for one incident", len(ds))
	}
}

func TestRestartKeepsAlertState(t *testing.T) {
	r := newRig(t, errRule)
	r.run(time.Minute, 5, time.Millisecond, true)
	id := r.alerts()[0].ID
	r.db.Close()
	r.db, _ = control.Open(r.dbPath)
	r.engine()
	r.run(time.Minute, 5, time.Millisecond, true)
	if as := r.alerts(); len(as) != 1 || as[0].ID != id {
		t.Fatalf("a restart must continue the same alert: %+v", as)
	}
}

func TestDisabledRuleResolves(t *testing.T) {
	r := newRig(t, errRule)
	r.run(time.Minute, 5, time.Millisecond, true)
	rules, _ := r.db.Rules()
	rules[0].Enabled = false
	r.db.SaveRule(rules[0])
	r.run(time.Minute, 5, time.Millisecond, true)
	if as := r.alerts(); len(as) != 1 || as[0].State != control.StateResolved {
		t.Fatalf("%+v", as[0])
	}
}

func TestHostMetricRule(t *testing.T) {
	r := newRig(t, control.Rule{Name: "CPU", Enabled: true, Kind: "threshold", Metric: "system.cpu.utilization", Compare: ">", Threshold: .9, WindowSec: 60, Severity: "warning"})
	for _, host := range []string{"h1", "h2"} {
		v := map[string]float64{"h1": .97, "h2": .2}[host]
		r.st.Write(bg, &store.Batch{Metrics: []*model.MetricPoint{{Name: "system.cpu.utilization", Unit: "1", Type: model.MetricGauge, Service: "agent", Host: host, TimeNS: start.UnixNano(), Value: v}}})
	}
	if err := r.e.Evaluate(bg, start.Add(5*time.Second)); err != nil {
		t.Fatal(err)
	}
	as := r.alerts()
	if len(as) != 1 || as[0].Host != "h1" || !strings.Contains(as[0].Summary, "97.0%") {
		t.Fatalf("%+v", as)
	}
}

func TestDeliveryToLocalFakes(t *testing.T) {
	r := newRig(t, latencyRule)
	smtp, err := fakes.NewSMTP("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer smtp.Close()
	hook, siem := fakes.NewHTTP(), fakes.NewHTTP()
	defer hook.Close()
	defer siem.Close()
	hook.Fail = func(n int) bool { return n == 1 } // the first attempt fails and must be retried
	d := notify.NewDispatcher(r.db, telemetry.New(), quiet,
		notify.Webhook{URL: hook.URL + "/hook", Secret: "s3cret", PublicURL: "http://127.0.0.1:7400"},
		notify.Email{Addr: smtp.Addr, From: "TraceFlow <alerts@example.test>", To: []string{"oncall@example.test"}},
		notify.SentinelX{URL: siem.URL, Token: "tok", Host: "h"})
	r.e.channels = d.Names
	r.run(5*time.Minute, 8, 200*time.Millisecond, false)
	r.run(time.Minute, 8, 8*time.Second, false)
	r.run(3*time.Minute, 8, 200*time.Millisecond, false)

	d.Every = 50 * time.Millisecond
	c, cancel := context.WithCancel(bg)
	done := make(chan struct{})
	go func() { d.Run(c); close(done) }()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) && (len(hook.Hits()) < 2 || len(smtp.Mails()) < 2 || len(siem.Hits()) < 2) {
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	<-done

	hits := hook.Hits()
	if len(hits) != 2 {
		t.Fatalf("%d webhook calls", len(hits))
	}
	for i, want := range []string{"firing", "resolved"} { // order is kept despite the retry
		var p struct {
			Event string
			URL   string
			Alert control.Alert
		}
		if err := json.Unmarshal(hits[i].Body, &p); err != nil || p.Event != want || p.Alert.RootCause.Services[0].Service != "payment" || !strings.Contains(p.URL, "/alerts/?id=") {
			t.Fatalf("webhook %d: %s", i, hits[i].Body)
		}
		h := hits[i].Header
		if h.Get("X-Traceflow-Signature") != "sha256="+notify.Sign("s3cret", h.Get("X-Traceflow-Timestamp"), hits[i].Body) {
			t.Fatal("signature mismatch")
		}
	}
	m := smtp.Mails()[0]
	if m.To[0] != "oncall@example.test" || !strings.Contains(m.Data, "Subject: [FIRING] Latency anomaly: gateway POST /orders") || !strings.Contains(m.Data, "payment ") {
		t.Fatalf("%+v", m)
	}
	x := siem.Hits()[0]
	var evs []map[string]any
	if err := json.Unmarshal(x.Body, &evs); err != nil || x.Path != "/api/v1/ingest/events" || x.Header.Get("Authorization") != "Bearer tok" ||
		evs[0]["action"] != "alert.firing" || evs[0]["severity"] != "critical" || evs[0]["attributes"].(map[string]any)["likely_contributor"] != "payment" {
		t.Fatalf("%s %s", x.Path, x.Body)
	}
}

func TestMailHeaderInjection(t *testing.T) {
	a := &control.Alert{Rule: "r", Service: "x\r\nBcc: evil@example.test", Summary: "s"}
	if s := notify.Title("firing", a); strings.ContainsAny(s, "\r\n") {
		t.Fatalf("%q", s)
	}
}

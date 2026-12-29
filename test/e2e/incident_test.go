package e2e

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Nishan3411/traceflow/internal/control"
	"github.com/Nishan3411/traceflow/internal/fakes"
	"github.com/Nishan3411/traceflow/internal/notify"
)

// TestPaymentIncident is the scenario from the project plan at a tenth of the
// real delays: orders take about 20 ms, then payment takes about 740 ms.
func TestPaymentIncident(t *testing.T) {
	hook, sentinel := fakes.NewHTTP(), fakes.NewHTTP()
	defer hook.Close()
	defer sentinel.Close()
	smtp, err := fakes.NewSMTP("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer smtp.Close()
	s := newStack(t, 7420, "TRACEFLOW_BUCKET=1s", "TRACEFLOW_EVAL_INTERVAL=1s", "TRACEFLOW_EDGE_WAIT=5s", "TRACEFLOW_HOST_INTERVAL=1s",
		"TRACEFLOW_WEBHOOK_URL="+hook.URL+"/hook", "TRACEFLOW_WEBHOOK_SECRET=e2e-secret",
		"TRACEFLOW_SMTP_ADDR="+smtp.Addr, "TRACEFLOW_SMTP_FROM=traceflow@example.test", "TRACEFLOW_SMTP_TO=oncall@example.test",
		"SENTINELX_URL="+sentinel.URL, "SENTINELX_TOKEN=sx-token")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Shorten recovery; everything else keeps its default.
	for _, r := range get[struct{ Rules []control.Rule }](t, s, "rules").Rules {
		r.ResolveSec = 3
		if err := s.API("PUT", "rules/"+itoa(r.ID), r, nil); err != nil {
			t.Fatal(err)
		}
	}
	events := listen(ctx, t, s)
	if err := s.StartShop(ctx); err != nil {
		t.Fatal(err)
	}
	loadCtx, endLoad := context.WithCancel(ctx)
	loaded := make(chan struct{})
	go func() { s.Load(loadCtx, 25, 20, 5); close(loaded) }()
	defer func() { endLoad(); <-loaded }()

	alerts := func(state string) []*control.Alert {
		return get[struct{ Alerts []*control.Alert }](t, s, "alerts?state="+state).Alerts
	}
	time.Sleep(30 * time.Second)
	for _, a := range append(alerts("firing"), alerts("resolved")...) {
		if a.Metric == "latency" {
			t.Errorf("false latency alert during normal traffic: %s", a.Summary)
		}
	}
	onset := time.Now()
	if err := s.Fault(true); err != nil {
		t.Fatal(err)
	}

	var a *control.Alert
	eventually(t, 25*time.Second, "a latency alert on the gateway", func() bool {
		for _, x := range alerts("firing") {
			if x.Service == "gateway" && x.Op == "POST /checkout" && x.Metric == "latency" && x.RootCause != nil {
				a = x
				return true
			}
		}
		return false
	})
	t.Logf("fired %.1f s after onset: %s", time.Unix(0, a.FiredNS).Sub(onset).Seconds(), a.Summary)
	if a.Severity != "critical" {
		t.Errorf("alert = %s %s %s", a.Service, a.Op, a.Severity)
	}

	t.Run("payment is ranked first", func(t *testing.T) {
		rc := a.RootCause
		for _, c := range rc.Services {
			t.Logf("%-14s %8.1f ms -> %8.1f ms  %+8.1f ms  %5.1f%%", c.Service, c.BaselineMS, c.CurrentMS, c.DeltaMS, 100*c.Share)
		}
		if len(rc.Services) != 5 {
			t.Fatalf("services = %d, want all five in the table", len(rc.Services))
		}
		top := rc.Services[0]
		if top.Service != "payment" || top.Share < .7 {
			t.Errorf("top contributor = %s with %.0f%%", top.Service, 100*top.Share)
		}
		if op := rc.Operations[0]; op.Service != "payment" || op.Op != "authorize card" {
			t.Errorf("top operation = %s %s", op.Service, op.Op)
		}
		var share, delta float64
		for _, c := range rc.Services {
			share += c.Share
			delta += c.DeltaMS
		}
		if math.Abs(share-1) > .01 || math.Abs(delta-rc.DeltaMS) > .01*rc.DeltaMS {
			t.Errorf("shares sum to %.3f and changes to %.1f of %.1f ms", share, delta, rc.DeltaMS)
		}
		if !strings.Contains(strings.ToLower(rc.Verdict), "likely") {
			t.Errorf("the verdict must be worded as a likelihood: %q", rc.Verdict)
		}
	})

	t.Run("every channel is notified once", func(t *testing.T) {
		want := "gateway POST /checkout"
		eventually(t, 10*time.Second, "all deliveries", func() bool {
			return count(hook.Hits(), want) > 0 && count(sentinel.Hits(), "gateway") > 0 && slices.ContainsFunc(smtp.Mails(), func(m fakes.Mail) bool { return strings.Contains(m.Data, want) })
		})
		for _, h := range hook.Hits() {
			if h.Header.Get("X-Traceflow-Signature") != "sha256="+notify.Sign("e2e-secret", h.Header.Get("X-Traceflow-Timestamp"), h.Body) {
				t.Error("webhook signature does not verify")
			}
		}
		h := sentinel.Hits()[0]
		var evs []map[string]any
		if err := json.Unmarshal(h.Body, &evs); err != nil || len(evs) == 0 {
			t.Fatalf("SentinelX body: %v %s", err, h.Body)
		}
		if h.Path != "/api/v1/ingest/events" || h.Header.Get("Authorization") != "Bearer sx-token" {
			t.Errorf("SentinelX request = %s %s", h.Path, h.Header)
		}
		for _, k := range []string{"timestamp", "source", "host", "action", "outcome", "severity", "message", "attributes"} {
			if evs[0][k] == nil {
				t.Errorf("SentinelX event has no %s", k)
			}
		}
	})

	t.Run("the browser is told", func(t *testing.T) {
		eventually(t, 5*time.Second, "alert and tick events", func() bool {
			seen := map[string]bool{}
			for _, e := range events() {
				if e.Type == "tick" {
					seen["tick"] = true
				}
				var x control.Alert
				if e.Type == "alert" && json.Unmarshal(e.Data, &x) == nil && x.ID == a.ID && x.State == "firing" {
					seen["alert"] = true
				}
			}
			return seen["tick"] && seen["alert"]
		})
	})

	t.Run("a slow trace shows the critical path", func(t *testing.T) {
		id := a.RootCause.Exemplars[0]
		tr := get[struct {
			Trace struct {
				Root     float64 `json:"root_duration_ms"`
				Critical []struct {
					Start float64 `json:"start_ms"`
					End   float64 `json:"end_ms"`
				} `json:"critical_path"`
				Services []struct {
					Service  string
					Critical float64 `json:"critical_ms"`
				}
				Spans []struct{ Service string }
			}
			Logs []struct{ Body string }
		}](t, s, "traces/"+id)
		var path float64
		for _, c := range tr.Trace.Critical {
			path += c.End - c.Start
		}
		if math.Abs(path-tr.Trace.Root) > .001*tr.Trace.Root {
			t.Errorf("critical path covers %.2f of %.2f ms", path, tr.Trace.Root)
		}
		if tr.Trace.Services[0].Service != "payment" {
			t.Errorf("most critical time in %s", tr.Trace.Services[0].Service)
		}
		if !slices.ContainsFunc(tr.Logs, func(l struct{ Body string }) bool { return strings.Contains(l.Body, "reservation expired") }) {
			t.Errorf("trace logs = %v", tr.Logs)
		}
	})

	t.Run("map, queries, N+1, errors and hosts", func(t *testing.T) {
		m := get[struct {
			Edges []struct{ Service, Target, Protocol string }
		}](t, s, "map?range=5m")
		for _, want := range [][2]string{{"gateway", "orders"}, {"gateway", "inventory"}, {"orders", "inventory"}, {"orders", "payment"}, {"orders", "notification"}} {
			if !slices.ContainsFunc(m.Edges, func(e struct{ Service, Target, Protocol string }) bool {
				return e.Service == want[0] && e.Target == want[1]
			}) {
				t.Errorf("no edge %s -> %s in %v", want[0], want[1], m.Edges)
			}
		}
		if n := len(slices.DeleteFunc(m.Edges, func(e struct{ Service, Target, Protocol string }) bool { return e.Protocol == "db" })); n != 5 {
			t.Errorf("%d service edges, want 5: %v", n, m.Edges)
		}
		qs := get[struct {
			Queries []struct{ Service, Statement string }
		}](t, s, "queries?range=5m").Queries
		stock := 0
		for _, q := range qs {
			if strings.HasPrefix(q.Statement, "SELECT name, available FROM stock") {
				stock++
				if !strings.HasSuffix(q.Statement, "sku = ?") {
					t.Errorf("literal was kept: %s", q.Statement)
				}
			}
		}
		if stock != 1 {
			t.Errorf("200 inlined ids became %d statements, want 1", stock)
		}
		n := get[struct {
			Findings []struct {
				Service, Op, Statement string
				Avg                    float64 `json:"avg_repeats"`
			}
		}](t, s, "nplusone?range=5m").Findings
		if len(n) != 1 || n[0].Service != "orders" || n[0].Avg != 8 {
			t.Errorf("N+1 findings = %+v, want the one in orders with 8 repeats", n)
		}
		es := get[struct {
			Errors []struct{ Fingerprint, Type string }
		}](t, s, "errors?range=5m&service=inventory").Errors
		if len(es) != 1 || !strings.Contains(es[0].Type, "unknownSKU") {
			t.Fatalf("error groups = %+v, want one unknownSKU group", es)
		}
		if e := get[struct{ Error struct{ Stack string } }](t, s, "errors/"+es[0].Fingerprint).Error; !strings.Contains(e.Stack, "shop.go") {
			t.Errorf("stack trace = %q", e.Stack)
		}
		h := get[map[string]json.RawMessage](t, s, "hosts?range=1m")
		for _, k := range []string{"system_cpu", "system_memory", "process_cpu", "process_memory"} {
			var ser []struct{ Host string }
			if json.Unmarshal(h[k], &ser); len(ser) == 0 || ser[0].Host != "demo-host" {
				t.Errorf("%s = %.200s", k, h[k])
			}
		}
	})

	if err := s.Fault(false); err != nil {
		t.Fatal(err)
	}
	eventually(t, 40*time.Second, "the latency alerts to resolve", func() bool {
		return !slices.ContainsFunc(alerts("firing"), func(x *control.Alert) bool { return x.Metric == "latency" })
	})
	eventually(t, 10*time.Second, "the resolved notice", func() bool {
		return slices.ContainsFunc(hook.Hits(), func(h fakes.Hit) bool {
			return strings.Contains(string(h.Body), "[RESOLVED]") && strings.Contains(string(h.Body), "gateway POST /checkout")
		})
	})
	if n := count(hook.Hits(), "[FIRING] Latency anomaly: gateway POST /checkout"); n != 1 {
		t.Errorf("the gateway alert was announced %d times, want once", n)
	}
}

func count(hits []fakes.Hit, sub string) (n int) {
	for _, h := range hits {
		if strings.Contains(string(h.Body), sub) {
			n++
		}
	}
	return n
}

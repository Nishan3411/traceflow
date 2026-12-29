package rootcause

import (
	"context"
	"encoding/binary"
	"math"
	"math/rand/v2"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/store"
	"github.com/Nishan3411/traceflow/internal/store/sqlite"
)

const (
	t0  = int64(1_770_000_000_000_000_000)
	ms  = int64(1e6)
	sec = int64(1e9)
)

func sid(n int) (s model.SpanID)  { binary.BigEndian.PutUint64(s[:], uint64(n)); return }
func tid(n int) (t model.TraceID) { binary.BigEndian.PutUint64(t[8:], uint64(n)); return }

// order builds one checkout: gateway -> inventory (parallel cache lookup),
// then payment, which issues calls sequential queries.
func order(n int, at int64, payMS, calls int, r *rand.Rand) []*model.Span {
	jit := func(v int) int64 { return int64(float64(v)*(.9+.2*r.Float64())) * ms }
	mk := func(id, parent int, svc, op string, kind model.SpanKind, start, dur int64) *model.Span {
		return &model.Span{TraceID: tid(n), SpanID: sid(id), ParentID: sid(parent), Service: svc, Op: op, Name: op, Kind: kind, StartNS: start, DurationNS: dur}
	}
	inv, pay := jit(40), jit(payMS)
	db := jit(5)
	spans := []*model.Span{
		mk(2, 1, "gateway", "call inventory", model.KindClient, at+5*ms, inv+2*ms),
		mk(3, 2, "inventory", "GET /stock", model.KindServer, at+6*ms, inv),
		mk(4, 1, "gateway", "call payment", model.KindClient, at+10*ms+inv, pay+int64(calls)*db+2*ms),
		mk(5, 4, "payment", "POST /charge", model.KindServer, at+11*ms+inv, pay+int64(calls)*db),
	}
	for i := range calls {
		q := mk(10+i, 5, "payment", "SELECT ledger", model.KindClient, at+11*ms+inv+int64(i)*db, db)
		q.DBSystem, q.DBHash = "sqlite", "h"
		spans = append(spans, q)
	}
	return append(spans, mk(1, 0, "gateway", "POST /orders", model.KindServer, at, 20*ms+inv+pay+int64(calls)*db))
}

func setup(t *testing.T, curPay, curCalls int) *Result {
	t.Helper()
	st, err := sqlite.Open(sqlite.Options{Path: filepath.Join(t.TempDir(), "t.db")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	r := rand.New(rand.NewPCG(1, 1))
	b := &store.Batch{}
	for i := range 100 {
		b.Spans = append(b.Spans, order(i+1, t0+int64(i)*sec, 90, 2, r)...)
	}
	for i := range 30 {
		b.Spans = append(b.Spans, order(1000+i, t0+200*sec+int64(i)*sec, curPay, curCalls, r)...)
	}
	if _, err := st.Write(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	res, err := Analyze(context.Background(), st, Request{Service: "gateway", Op: "POST /orders",
		Baseline: Window{t0, t0 + 110*sec}, Current: Window{t0 + 200*sec, t0 + 260*sec}})
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func sum(cs []Contribution) (s float64) {
	for _, c := range cs {
		s += c.Share
	}
	return
}

func TestSlowPaymentRankedFirst(t *testing.T) {
	r := setup(t, 7500, 2)
	if r.Services[0].Service != "payment" || r.Services[0].Share < .95 || r.Confidence != "strong" {
		t.Fatalf("%+v %s", r.Services[0], r.Confidence)
	}
	if r.Operations[0].Op != "POST /charge" {
		t.Fatalf("the slow code is in the handler itself: %+v", r.Operations[0])
	}
	for _, cs := range [][]Contribution{r.Services, r.Operations} {
		if s := sum(cs); math.Abs(s-1) > 1e-6 {
			t.Fatalf("shares must add up to 100%%, got %v", s)
		}
	}
	if !strings.Contains(r.Verdict, "most likely contributor") {
		t.Fatal(r.Verdict)
	}
	if r.BaselineTraces != 80 || r.CurrentTraces != 30 {
		t.Fatalf("%d and %d traces", r.BaselineTraces, r.CurrentTraces)
	}
}

func TestRepeatedCallsAreExplained(t *testing.T) {
	r := setup(t, 90, 60)
	top := r.Operations[0]
	if top.Op != "SELECT ledger" || top.Kind != "database" || !strings.Contains(strings.Join(top.Evidence, ";"), "from 2.0 to 60.0") {
		t.Fatalf("%+v", top)
	}
}

func TestNoChangeSaysSo(t *testing.T) {
	r := setup(t, 90, 2)
	if r.Confidence != "none" || !strings.HasPrefix(r.Verdict, "No meaningful") {
		t.Fatalf("%s: %s", r.Confidence, r.Verdict)
	}
}

func TestTooFewTraces(t *testing.T) {
	res := &Result{}
	rank(res, []*profile{{totalMS: 1}}, nil)
	if res.Confidence != "none" || !strings.HasPrefix(res.Verdict, "Not enough") {
		t.Fatal(res.Verdict)
	}
}

func TestSuperiority(t *testing.T) {
	if s := superiority([]float64{1, 2, 3}, []float64{4, 5}); s != 1 {
		t.Fatal(s)
	}
	if s := superiority([]float64{1, 1}, []float64{1, 1}); s != .5 {
		t.Fatal(s)
	}
}

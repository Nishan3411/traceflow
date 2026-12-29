package tracetree

import (
	"encoding/binary"
	"math/rand/v2"
	"testing"

	"github.com/Nishan3411/traceflow/internal/model"
)

func id(n int) (s model.SpanID) {
	binary.BigEndian.PutUint64(s[:], uint64(n))
	return
}

func sp(n, parent int, start, end int64) *model.Span {
	return &model.Span{SpanID: id(n), ParentID: id(parent), StartNS: start, DurationNS: end - start,
		Kind: model.KindInternal, Service: "svc"}
}

type want struct{ self, crit int64 }

func check(t *testing.T, tr *Tree, w map[int]want) {
	t.Helper()
	for n, x := range w {
		nd := tr.Node(id(n))
		if nd == nil {
			t.Fatalf("span %d missing", n)
		}
		if nd.SelfNS != x.self || nd.CriticalNS != x.crit {
			t.Errorf("span %d: self=%d critical=%d, want %d and %d", n, nd.SelfNS, nd.CriticalNS, x.self, x.crit)
		}
	}
}

func TestSequentialChildren(t *testing.T) {
	tr := Build([]*model.Span{sp(1, 0, 0, 100), sp(2, 1, 10, 30), sp(3, 1, 40, 90)})
	check(t, tr, map[int]want{1: {30, 30}, 2: {20, 20}, 3: {50, 50}})
}

// Two overlapping children: only the one the parent actually waited for is on
// the critical path, and self time subtracts the union and not the sum.
func TestParallelChildren(t *testing.T) {
	tr := Build([]*model.Span{sp(1, 0, 0, 100), sp(2, 1, 10, 60), sp(3, 1, 10, 90)})
	check(t, tr, map[int]want{1: {20, 20}, 2: {50, 0}, 3: {80, 80}})
}

func TestStaggeredOverlap(t *testing.T) {
	// 2 was still running when 3 started, so 2 did not trigger 3.
	tr := Build([]*model.Span{sp(1, 0, 0, 100), sp(2, 1, 0, 50), sp(3, 1, 40, 100)})
	check(t, tr, map[int]want{1: {0, 40}, 2: {50, 0}, 3: {60, 60}})
}

// Measured on the demo shop: a 7.5 s payment call seemed to end up to 21.5 us
// after the next step had started, because of clock drift inside one process.
// The whole call was then charged to the parent, and root-cause ranking blamed
// the wrong service.
func TestClockDriftBetweenSiblings(t *testing.T) {
	const ms = 1_000_000
	tr := Build([]*model.Span{sp(1, 0, 0, 7700*ms), sp(2, 1, 0, 7500*ms+21_500), sp(3, 1, 7500*ms, 7700*ms)})
	check(t, tr, map[int]want{1: {0, 0}, 2: {7500*ms + 21_500, 7500 * ms}, 3: {200 * ms, 200 * ms}})
	// A real overlap of 1% is still seen as parallel work.
	tr = Build([]*model.Span{sp(1, 0, 0, 7700*ms), sp(2, 1, 0, 7575*ms), sp(3, 1, 7500*ms, 7700*ms)})
	check(t, tr, map[int]want{1: {0, 7500 * ms}, 2: {7575 * ms, 0}, 3: {200 * ms, 200 * ms}})
}

func TestNestedPath(t *testing.T) {
	tr := Build([]*model.Span{sp(1, 0, 0, 100), sp(2, 1, 5, 95), sp(3, 2, 20, 80), sp(4, 3, 30, 70), sp(5, 1, 6, 10)})
	check(t, tr, map[int]want{1: {10, 10}, 2: {30, 30}, 3: {20, 20}, 4: {40, 40}, 5: {4, 0}})
}

func TestDetachedConsumerIsNotCritical(t *testing.T) {
	c := sp(2, 1, 50, 500)
	c.Kind = model.KindConsumer
	tr := Build([]*model.Span{sp(1, 0, 0, 100), c})
	check(t, tr, map[int]want{1: {50, 100}, 2: {450, 0}})
}

func TestChildClippedToParent(t *testing.T) {
	tr := Build([]*model.Span{sp(1, 0, 0, 100), sp(2, 1, 50, 103)})
	check(t, tr, map[int]want{1: {50, 50}, 2: {53, 50}})
}

func TestOrphansAndDuplicates(t *testing.T) {
	tr := Build([]*model.Span{sp(5, 99, 0, 9000), sp(1, 0, 0, 100), sp(1, 0, 0, 77)})
	if tr.Root().Span.SpanID != id(1) {
		t.Fatal("a true root must be preferred over a longer orphan")
	}
	if !tr.Node(id(5)).Orphan || len(tr.Nodes) != 2 {
		t.Fatal("orphan not flagged, or duplicate kept")
	}
}

func TestCycleTerminates(t *testing.T) {
	tr := Build([]*model.Span{sp(1, 2, 0, 10), sp(2, 3, 0, 10), sp(3, 1, 0, 10)})
	if len(tr.Nodes) != 3 {
		t.Fatalf("%d nodes, want all 3 reachable", len(tr.Nodes))
	}
}

func TestClockSkewCorrected(t *testing.T) {
	cl := sp(2, 1, 100, 200)
	cl.Kind = model.KindClient
	srv := sp(3, 2, 5100, 5180) // the remote clock is 5 s ahead
	srv.Kind, srv.Service = model.KindServer, "remote"
	inner := sp(4, 3, 5110, 5150)
	inner.Service = "remote"
	tr := Build([]*model.Span{sp(1, 0, 90, 210), cl, srv, inner})
	if n := tr.Node(id(3)); n.Start != 110 || n.End != 190 {
		t.Fatalf("server span moved to [%d,%d], want [110,190]", n.Start, n.End)
	}
	if n := tr.Node(id(4)); n.Start != 120 {
		t.Fatalf("descendants must shift too, start=%d", n.Start)
	}
	check(t, tr, map[int]want{1: {20, 20}, 2: {20, 20}, 3: {40, 40}, 4: {40, 40}})
	if srv.StartNS != 5100 {
		t.Fatal("the stored span must not be modified")
	}
}

// Whatever the shape of the trace, the critical path must partition the root:
// contiguous, in order, and summing exactly to the root duration.
func TestCriticalPathPartitionsRoot(t *testing.T) {
	r := rand.New(rand.NewPCG(7, 7))
	kinds := []model.SpanKind{model.KindInternal, model.KindClient, model.KindServer, model.KindConsumer}
	for iter := range 3000 {
		n := 1 + r.IntN(40)
		spans := []*model.Span{sp(1, 0, 1000, 1000+1+r.Int64N(1000))}
		for i := 2; i <= n; i++ {
			start := 900 + r.Int64N(1200)
			s := sp(i, 1+r.IntN(i-1), start, start+r.Int64N(600))
			s.Kind = kinds[r.IntN(len(kinds))]
			s.Service = string(rune('a' + r.IntN(3)))
			spans = append(spans, s)
		}
		r.Shuffle(len(spans), func(i, j int) { spans[i], spans[j] = spans[j], spans[i] })
		tr := Build(spans)
		root := tr.Root()
		at := root.Start
		for _, s := range tr.Critical {
			if s.Start != at || s.End <= s.Start {
				t.Fatalf("iter %d: gap or overlap at %d: %+v", iter, at, s)
			}
			at = s.End
		}
		if at != root.End {
			t.Fatalf("iter %d: path ends at %d, root at %d", iter, at, root.End)
		}
		for _, nd := range tr.Nodes {
			if nd.SelfNS < 0 || nd.SelfNS > nd.End-nd.Start {
				t.Fatalf("iter %d: self time %d outside [0,%d]", iter, nd.SelfNS, nd.End-nd.Start)
			}
		}
	}
}

func BenchmarkBuild1000(b *testing.B) {
	r := rand.New(rand.NewPCG(1, 1))
	spans := []*model.Span{sp(1, 0, 0, 1e9)}
	for i := 2; i <= 1000; i++ {
		s := r.Int64N(9e8)
		spans = append(spans, sp(i, 1+r.IntN(i-1), s, s+r.Int64N(1e8)))
	}
	for b.Loop() {
		Build(spans)
	}
}

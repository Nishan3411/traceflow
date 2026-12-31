package sketch

import (
	"math"
	"math/rand/v2"
	"slices"
	"testing"
)

func exact(sorted []float64, q float64) float64 {
	return sorted[max(int(math.Ceil(q*float64(len(sorted)))), 1)-1]
}

// The documented guarantee: relative error <= Alpha at every quantile.
func TestRelativeErrorBound(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	dists := map[string]func() float64{
		"lognormal": func() float64 { return math.Exp(r.NormFloat64()*1.5 + 4) },
		"uniform":   func() float64 { return 1 + r.Float64()*999 },
		"pareto":    func() float64 { return 5 / math.Pow(1-r.Float64(), 1/1.2) },
		"bimodal": func() float64 {
			if r.Float64() < 0.95 {
				return 200 + r.NormFloat64()*10
			}
			return 8000 + r.NormFloat64()*100
		},
	}
	for name, gen := range dists {
		s := New()
		vals := make([]float64, 50_000)
		for i := range vals {
			vals[i] = gen()
			s.Add(vals[i])
		}
		slices.Sort(vals)
		for _, q := range []float64{0.01, 0.5, 0.9, 0.95, 0.99, 0.999, 1} {
			want, got := exact(vals, q), s.Quantile(q)
			if rel := math.Abs(got-want) / want; rel > Alpha+1e-9 {
				t.Errorf("%s q=%v: got %v want %v, relative error %.4f", name, q, got, want, rel)
			}
		}
	}
}

func TestMergeEqualsSingleSketch(t *testing.T) {
	r := rand.New(rand.NewPCG(3, 4))
	whole, merged := New(), New()
	for part := range 20 {
		p := New()
		for range 500 {
			v := math.Exp(r.NormFloat64()) * float64(part+1)
			whole.Add(v)
			p.Add(v)
		}
		merged.Merge(p)
	}
	if !slices.Equal(whole.Encode(), merged.Encode()) {
		t.Fatal("merging partial sketches must equal one sketch over all data")
	}
}

func TestEncodeRoundTrip(t *testing.T) {
	s := New()
	for _, v := range []float64{0, -3, 0.001, 1, 1, 5000, 1e9} {
		s.Add(v)
	}
	got, err := Decode(s.Encode())
	if err != nil {
		t.Fatal(err)
	}
	for q := 0.0; q <= 1; q += 0.05 {
		if got.Quantile(q) != s.Quantile(q) {
			t.Fatalf("q=%v differs after round trip", q)
		}
	}
	if got.Count() != 7 {
		t.Fatalf("count = %d", got.Count())
	}
}

func TestEmptyAndHostileValues(t *testing.T) {
	s := New()
	if s.Quantile(0.5) != 0 {
		t.Fatal("empty sketch must return 0")
	}
	s.Add(math.NaN())
	s.Add(math.Inf(1))
	if s.Count() != 0 {
		t.Fatal("NaN and Inf must be ignored")
	}
	for e := -300; e <= 300; e++ {
		s.Add(math.Pow(10, float64(e)))
	}
	if len(s.counts) > maxBuckets {
		t.Fatalf("%d buckets, limit %d", len(s.counts), maxBuckets)
	}
	if got := s.Quantile(1); math.Abs(got-1e300)/1e300 > Alpha {
		t.Fatalf("collapsing must keep the high tail: %v", got)
	}
}

func FuzzDecode(f *testing.F) {
	s := New()
	s.Add(12)
	s.Add(900)
	f.Add(s.Encode())
	f.Fuzz(func(t *testing.T, b []byte) {
		if s, err := Decode(b); err == nil {
			s.Quantile(0.99)
			s.Encode()
		}
	})
}

func BenchmarkAdd(b *testing.B) {
	s := New()
	for i := 0; b.Loop(); i++ {
		s.Add(float64(i%1000) + 1)
	}
}

func TestBucketsHoldEveryValue(t *testing.T) {
	s := New()
	for _, v := range []float64{0, 3, 3, 250, 7400} {
		s.Add(v)
	}
	b := s.Buckets()
	if len(b) != 4 || b[0] != [2]float64{0, 1} || b[1][1] != 2 {
		t.Fatal(b)
	}
	for i, want := range []float64{0, 3, 250, 7400} {
		if math.Abs(b[i][0]-want) > Alpha*want+1e-9 {
			t.Fatalf("%v is not near %v", b[i][0], want)
		}
	}
}

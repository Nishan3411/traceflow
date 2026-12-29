package anomaly

import (
	"math"
	"testing"

	"github.com/Nishan3411/traceflow/internal/sketch"
)

func steady(n int, v float64, count uint64) []Point {
	ps := make([]Point, n)
	for i := range ps {
		x := v * (1 + .03*math.Sin(float64(i)*1.7))
		ps[i] = Point{T: int64(i), Value: x, Mid: x / 2, Count: count}
	}
	return ps
}

func Replay(c Config, ps []Point) []Verdict {
	d := New(c)
	out := make([]Verdict, len(ps))
	for i, p := range ps {
		out[i] = d.Push(p)
	}
	return out
}

func TestQuietSeriesUsesWiderBuckets(t *testing.T) {
	raw := make([]Raw, 200)
	for i := range raw {
		sk := sketch.New()
		for j := range 4 {
			sk.Add(100 + float64((i*7+j*13)%20))
		}
		if i >= 150 {
			sk = sketch.New()
			sk.AddN(900, 4)
		}
		raw[i] = Raw{T: int64(i), Count: 4, Sketch: sk}
	}
	if w := chooseWidth(raw); w != 3 {
		t.Fatalf("width %d", w)
	}
	vs := Judge(Default(Latency), raw)
	if vs[149].Anomalous || vs[157].Anomalous || !vs[158].Anomalous || !vs[199].Anomalous {
		t.Fatal("three complete wide buckets are needed, and incomplete ones repeat the last verdict")
	}
}

func TestLatencyStepNeedsAgreement(t *testing.T) {
	ps := steady(50, 200, 20)
	for i := 40; i < 50; i++ {
		ps[i].Value = 8000
	}
	vs := Replay(Default(Latency), ps)
	for i, v := range vs {
		if want := i >= 42; v.Anomalous != want { // the third outlier in a row
			t.Fatalf("bucket %d anomalous=%v", i, v.Anomalous)
		}
	}
	if v := vs[49]; math.Abs(v.Expected-200) > 10 || v.Observed != 8000 {
		t.Fatalf("the incident leaked into its baseline: %+v", v)
	}
}

func TestSilentCases(t *testing.T) {
	for name, mod := range map[string]func([]Point){
		"one slow bucket": func(p []Point) { p[45].Value = 9000 },
		"20% slower": func(p []Point) {
			for i := 40; i < 60; i++ {
				p[i].Value *= 1.2
			}
		},
		"faster": func(p []Point) {
			for i := 40; i < 60; i++ {
				p[i].Value /= 10
			}
		},
		"too few requests": func(p []Point) {
			for i := 40; i < 60; i++ {
				p[i].Value, p[i].Count = 9000, 2
			}
		},
	} {
		ps := steady(60, 200, 20)
		mod(ps)
		for i, v := range Replay(Default(Latency), ps) {
			if v.Anomalous {
				t.Errorf("%s: false alarm at %d", name, i)
				break
			}
		}
	}
	for _, v := range Replay(Default(Latency), []Point{{Value: 1, Count: 9}, {Value: 900, Count: 9}, {Value: 900, Count: 9}, {Value: 900, Count: 9}}) {
		if v.Judged || v.Anomalous {
			t.Fatal("no verdict is allowed before the minimum baseline")
		}
	}
}

// 60% of requests double while the tail stays put: only the median moves.
func TestMedianShiftUnderSteadyTail(t *testing.T) {
	ps := steady(50, 200, 20)
	for i := 40; i < 50; i++ {
		ps[i].Mid *= 1.9
	}
	if v := Replay(Default(Latency), ps)[45]; !v.Anomalous || v.Stat != "p50" {
		t.Fatalf("%+v", v)
	}
}

func TestErrorRate(t *testing.T) {
	ps := steady(60, 1, 20)
	for i := 40; i < 60; i++ {
		ps[i].Bad = 6
	}
	vs := Replay(Default(ErrorRate), ps)
	if !vs[45].Anomalous || vs[39].Anomalous || vs[45].Observed != .3 {
		t.Fatalf("%+v", vs[45])
	}
	ps = steady(60, 1, 20)
	for i := 20; i < 60; i += 7 { // an isolated failure now and then is normal
		ps[i].Bad = 1
	}
	for i, v := range Replay(Default(ErrorRate), ps) {
		if v.Anomalous {
			t.Fatalf("false alarm at %d", i)
		}
	}
}

func TestTrafficDrop(t *testing.T) {
	ps := steady(60, 1, 50)
	for i := 40; i < 60; i++ {
		ps[i].Count = 0
	}
	vs := Replay(Default(Traffic), ps)
	if vs[43].Anomalous || !vs[44].Anomalous {
		t.Fatal("five empty buckets in a row are an outage, four are not")
	}
}

// Guards the measured quality. The seeds differ from those used to choose the
// defaults, and from those behind the published numbers.
func TestDetectionQualityOnSimulation(t *testing.T) {
	var ours, naive Score
	for seed := uint64(900); seed < 902; seed++ {
		for _, s := range Simulate(seed, 8640) {
			ours.Evaluate(s, Flags(Judge(Default(s.Metric), s.Buckets)), 6)
			naive.Evaluate(s, ThreeSigma(s, 120), 6)
		}
	}
	ours.Finish()
	naive.Finish()
	t.Logf("robust: %+v", ours)
	t.Logf("3-sigma: %+v", naive)
	if ours.Recall < .8 || ours.FalsePerDay > 1 {
		t.Errorf("quality regressed: recall %.2f, %.2f false alarms per series-day", ours.Recall, ours.FalsePerDay)
	}
	if ours.FalsePerDay >= naive.FalsePerDay {
		t.Error("the robust detector must raise fewer false alarms than three sigma")
	}
}

func BenchmarkReplay360(b *testing.B) {
	ps := steady(360, 200, 20)
	for b.Loop() {
		Replay(Default(Latency), ps)
	}
}

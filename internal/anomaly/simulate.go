package anomaly

import (
	"math"
	"math/rand/v2"
	"sort"

	"github.com/Nishan3411/traceflow/internal/sketch"
)

// Incident is a labelled period [Start, End) of buckets.
type Incident struct {
	Kind       string
	Start, End int
}

type Scenario struct {
	Name      string
	Metric    Metric
	Buckets   []Raw
	Incidents []Incident
}

// Simulate generates labelled series request by request: Poisson arrivals with
// a daily cycle, log-normal service times and a heavy tail. The benign events
// (traffic surges, small deploy regressions, single slow buckets) are what a
// detector should stay silent about, and carry no label.
func Simulate(seed uint64, buckets int) []Scenario {
	r := rand.New(rand.NewPCG(seed, 0x7f4a7c15))
	const perDay = 8640 // buckets of 10 s
	type profile struct {
		name             string
		rate, med, sigma float64 // requests per bucket, ms, log-scale spread
		tail, errs       float64
	}
	profiles := []profile{
		{"steady", 60, 120, .25, .005, .002},
		{"noisy", 40, 80, .8, .03, .01},
		{"quiet", 7, 200, .4, .01, .01},
		{"fast", 200, 4, .3, .002, .0005},
	}
	var out []Scenario
	for _, p := range profiles {
		for _, metric := range []Metric{Latency, ErrorRate, Traffic} {
			if metric == Traffic && p.rate < 20 {
				continue // a quiet endpoint has no traffic floor to fall below
			}
			s := Scenario{Name: p.name, Metric: metric}
			slow, tailP, errP, vol := fill(buckets, 1), fill(buckets, p.tail), fill(buckets, p.errs), fill(buckets, 1)
			at := 400 + r.IntN(300)
			kinds := map[Metric][]string{Latency: {"step 2.5x", "ramp to 4x", "slow tail 20%"}, ErrorRate: {"errors 25%", "errors 60%"}, Traffic: {"outage"}}[metric]
			benign := []string{"traffic surge 3x", "deploy +20%", "single slow bucket"}
			for i := 0; at+120 < buckets; i++ {
				n := 12 + r.IntN(48) // 2 to 10 minutes
				label := ""
				if i%2 == 0 {
					label = kinds[r.IntN(len(kinds))]
				} else {
					label = benign[r.IntN(len(benign))]
				}
				if label == "single slow bucket" {
					n = 1
				}
				for j := at; j < at+n; j++ {
					switch label {
					case "step 2.5x":
						slow[j] = 2.5
					case "ramp to 4x":
						slow[j] = 1 + 3*float64(j-at)/float64(n)
					case "slow tail 20%":
						tailP[j] = .2
					case "errors 25%":
						errP[j] = .25
					case "errors 60%":
						errP[j] = .6
					case "outage":
						vol[j] = .02
					case "traffic surge 3x":
						vol[j] = 3
					case "deploy +20%":
						slow[j] = 1.2
					case "single slow bucket":
						slow[j] = 6
					}
				}
				if i%2 == 0 {
					s.Incidents = append(s.Incidents, Incident{label, at, at + n})
				}
				at += n + 300 + r.IntN(500)
			}
			for i := range buckets {
				day := 1 + .5*math.Sin(2*math.Pi*float64(i)/perDay)
				n := poisson(r, p.rate*day*vol[i])
				sk := sketch.New()
				pt := Raw{T: int64(i), Count: uint64(n), Sketch: sk}
				for range n {
					ms := p.med * slow[i] * math.Exp(r.NormFloat64()*p.sigma)
					if r.Float64() < tailP[i] {
						ms *= 5 + r.Float64()*10
					}
					sk.Add(ms)
					if r.Float64() < errP[i] {
						pt.Bad++
					}
				}
				s.Buckets = append(s.Buckets, pt)
			}
			out = append(out, s)
		}
	}
	return out
}

func fill(n int, v float64) []float64 {
	x := make([]float64, n)
	for i := range x {
		x[i] = v
	}
	return x
}

func poisson(r *rand.Rand, mean float64) int {
	if mean > 100 {
		return max(0, int(math.Round(mean+r.NormFloat64()*math.Sqrt(mean))))
	}
	l, k, p := math.Exp(-mean), 0, 1.0
	for {
		if p *= r.Float64(); p <= l {
			return k
		}
		k++
	}
}

type Score struct {
	Incidents   int     `json:"incidents"`
	Detected    int     `json:"detected"`
	Alarms      int     `json:"alarms"`
	FalseAlarms int     `json:"false_alarms"`
	Recall      float64 `json:"recall"`
	Precision   float64 `json:"precision"`
	// MedianDelay counts buckets from the start of an incident to its alarm.
	MedianDelay float64        `json:"median_delay_buckets"`
	SeriesDays  float64        `json:"series_days"`
	FalsePerDay float64        `json:"false_alarms_per_series_day"`
	Missed      map[string]int `json:"missed_by_kind,omitempty"`

	delays []float64
}

// Evaluate counts alarms as episodes, the way a person is paged: one alarm per
// unbroken run of anomalous buckets. An alarm is true if it starts during an
// incident or within grace buckets after it.
func (sc *Score) Evaluate(s Scenario, flags []bool, grace int) {
	hit := make([]bool, len(s.Incidents))
	for i, f := range flags {
		if !f || i > 0 && flags[i-1] {
			continue
		}
		sc.Alarms++
		ok := false
		for k, in := range s.Incidents {
			if i >= in.Start && i < in.End+grace {
				ok = true
				if !hit[k] {
					hit[k] = true
					sc.delays = append(sc.delays, float64(i-in.Start+1))
				}
			}
		}
		if !ok {
			sc.FalseAlarms++
		}
	}
	for k, h := range hit {
		sc.Incidents++
		if h {
			sc.Detected++
		} else {
			if sc.Missed == nil {
				sc.Missed = map[string]int{}
			}
			sc.Missed[s.Incidents[k].Kind]++
		}
	}
	sc.SeriesDays += float64(len(s.Buckets)) / 8640
}

func (sc *Score) Finish() {
	if sc.Incidents > 0 {
		sc.Recall = float64(sc.Detected) / float64(sc.Incidents)
	}
	if sc.Alarms > 0 {
		sc.Precision = 1 - float64(sc.FalseAlarms)/float64(sc.Alarms)
	}
	if sc.SeriesDays > 0 {
		sc.FalsePerDay = float64(sc.FalseAlarms) / sc.SeriesDays
	}
	sort.Float64s(sc.delays)
	if n := len(sc.delays); n > 0 {
		sc.MedianDelay = sc.delays[n/2]
	}
}

// ThreeSigma is the textbook alternative, kept for comparison: flag a bucket
// more than three standard deviations above the rolling mean of the last
// window buckets, whatever those contained. It gets the same 3-of-4 agreement
// rule, so that the comparison is about the baseline and nothing else.
func ThreeSigma(s Scenario, window int) []bool {
	val := func(p Raw) float64 {
		switch s.Metric {
		case ErrorRate:
			return float64(p.Bad) / math.Max(float64(p.Count), 1)
		case Traffic:
			return -float64(p.Count)
		}
		return p.Sketch.Quantile(.95)
	}
	out := make([]bool, len(s.Buckets))
	var sum, sq float64
	xs := make([]float64, len(s.Buckets))
	for i, p := range s.Buckets {
		xs[i] = val(p)
	}
	for i, x := range xs {
		if i >= window {
			mean := sum / float64(window)
			sd := math.Sqrt(math.Max(sq/float64(window)-mean*mean, 0))
			out[i] = x > mean+3*sd && x != mean
			o := xs[i-window]
			sum -= o
			sq -= o * o
		}
		sum += x
		sq += x * x
	}
	agreed := make([]bool, len(out))
	for i := range out {
		n := 0
		for _, o := range out[max(0, i-3) : i+1] {
			if o {
				n++
			}
		}
		agreed[i] = n >= 3
	}
	return agreed
}

func Flags(vs []Verdict) []bool {
	out := make([]bool, len(vs))
	for i, v := range vs {
		out[i] = v.Anomalous
	}
	return out
}

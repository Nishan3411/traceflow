// Package anomaly finds unusual buckets in latency, error and traffic series.
//
// Each new bucket is compared with a robust baseline: the median and the median
// absolute deviation (MAD) of recent normal buckets. Unlike a mean and standard
// deviation, neither moves much when up to half of the window is contaminated,
// so an incident cannot hide itself by inflating its own baseline. Latency is
// compared on a log scale, because latency noise is multiplicative.
//
// Statistical significance alone pages people at night for a 4% change, so a
// bucket must also clear a minimum practical effect, and several of the last
// few buckets must agree before the series is called anomalous.
package anomaly

import (
	"math"
	"slices"

	"github.com/Nishan3411/traceflow/internal/sketch"
)

type Metric string

const (
	Latency   Metric = "latency"    // Value is p95 and Mid is p50, in ms; high is bad
	ErrorRate Metric = "error_rate" // Bad out of Count; high is bad
	Traffic   Metric = "traffic"    // Count per bucket; low is bad
)

type Point struct {
	T     int64
	Value float64
	Mid   float64
	Count uint64
	Bad   uint64
}

type Config struct {
	Metric      Metric
	Window      int     // accepted buckets kept as baseline
	MinBaseline int     // no verdict until this many
	MinCount    uint64  // requests a bucket needs before it is judged
	Threshold   float64 // robust z-score
	MinRatio    float64 // latency: at least this many times the median; traffic: at most 1/MinRatio of it
	MinIncrease float64 // error rate: absolute increase
	Need, Of    int     // anomalous if Need of the last Of judged buckets are
}

func Default(m Metric) Config {
	c := Config{Metric: m, Window: 120, MinBaseline: 18, MinCount: 5, Threshold: 4, MinRatio: 1.5, MinIncrease: 0.05, Need: 3, Of: 4}
	if m == Traffic {
		c.MinCount, c.MinRatio, c.Need, c.Of = 0, 3, 5, 5
	}
	return c
}

type Verdict struct {
	Judged    bool    // enough data to say anything
	Outlier   bool    // this bucket on its own
	Anomalous bool    // enough recent outliers
	Score     float64 // robust z-score
	Stat      string  // which statistic Observed is: p50, p95, error_rate or requests
	Observed  float64
	Expected  float64 // baseline median, or pooled error rate
	Baseline  int     // buckets behind Expected
}

// Detector consumes one series in time order.
type Detector struct {
	cfg    Config
	base   []Point
	recent []bool
	buf    []float64
}

func New(c Config) *Detector { return &Detector{cfg: c} }

func (d *Detector) Push(p Point) Verdict {
	v := Verdict{Baseline: len(d.base), Observed: p.Value}
	if p.Count < d.cfg.MinCount { // too few requests to judge, or to learn from
		v.Anomalous = d.agreed()
		return v
	}
	if len(d.base) >= d.cfg.MinBaseline {
		v.Judged = true
		switch d.cfg.Metric {
		case ErrorRate:
			d.judgeErrors(p, &v)
		case Traffic:
			d.judgeTraffic(p, &v)
		default:
			d.judgeLatency(p, &v)
		}
		d.recent = append(d.recent, v.Outlier)
		if len(d.recent) > d.cfg.Of {
			d.recent = d.recent[1:]
		}
	}
	v.Anomalous = d.agreed()
	// Outliers never enter the baseline. A permanent shift is accepted as the
	// new normal once it fills the history that callers replay.
	if !v.Outlier {
		d.base = append(d.base, p)
		if len(d.base) > d.cfg.Window {
			d.base = slices.Delete(d.base, 0, 1)
		}
	}
	return v
}

func (d *Detector) agreed() bool {
	n := 0
	for _, o := range d.recent {
		if o {
			n++
		}
	}
	return n >= d.cfg.Need
}

// robust returns the median of f over the baseline and its MAD, scaled to
// match a standard deviation for normally distributed data.
func (d *Detector) robust(f func(Point) float64) (med, scale float64) {
	d.buf = d.buf[:0]
	for _, b := range d.base {
		d.buf = append(d.buf, f(b))
	}
	med = median(d.buf)
	for i, x := range d.buf {
		d.buf[i] = math.Abs(x - med)
	}
	return med, 1.4826 * median(d.buf)
}

func median(x []float64) float64 {
	slices.Sort(x)
	n := len(x)
	if n == 0 {
		return 0
	}
	if n%2 == 1 {
		return x[n/2]
	}
	return (x[n/2-1] + x[n/2]) / 2
}

// minLogScale stops a perfectly steady series from having zero spread, where
// any change at all would score infinitely high. It corresponds to 5% noise.
const minLogScale = 0.05

// judgeLatency tests p95 and p50 separately and keeps the stronger signal. p95
// alone sees a slow tail that leaves most requests untouched. On a noisy
// endpoint, though, p95 of a few dozen requests jumps around so much that a
// doubling is lost in it, while the median is several times steadier.
func (d *Detector) judgeLatency(p Point, v *Verdict) {
	lg := func(ms float64) float64 { return math.Log(math.Max(ms, 0.01)) }
	for i, f := range []func(Point) float64{func(b Point) float64 { return b.Value }, func(b Point) float64 { return b.Mid }} {
		x := f(p)
		med, scale := d.robust(func(b Point) float64 { return lg(f(b)) })
		expected := math.Exp(med)
		score := (lg(x) - med) / math.Max(scale, minLogScale)
		outlier := score > d.cfg.Threshold && x > expected*d.cfg.MinRatio && x-expected > 1
		if i == 0 || outlier && (!v.Outlier || score > v.Score) {
			v.Score, v.Expected, v.Observed, v.Outlier = score, expected, x, outlier
			v.Stat = [...]string{"p95", "p50"}[i]
		}
	}
}

// judgeErrors is a one-sided binomial test against the pooled baseline rate.
// The pooled rate is smoothed, so a service that has never failed does not get
// an impossible baseline of exactly zero.
func (d *Detector) judgeErrors(p Point, v *Verdict) {
	v.Stat = "error_rate"
	var bad, n float64
	for _, b := range d.base {
		bad += float64(b.Bad)
		n += float64(b.Count)
	}
	rate := (bad + 1) / (n + 2)
	v.Expected = bad / math.Max(n, 1)
	v.Observed = float64(p.Bad) / float64(p.Count)
	v.Score = (v.Observed - rate) / math.Sqrt(rate*(1-rate)/float64(p.Count))
	v.Outlier = v.Score > d.cfg.Threshold && v.Observed-v.Expected > d.cfg.MinIncrease && p.Bad >= 2
}

func (d *Detector) judgeTraffic(p Point, v *Verdict) {
	v.Stat = "requests"
	med, scale := d.robust(func(b Point) float64 { return float64(b.Count) })
	v.Expected, v.Observed = med, float64(p.Count)
	// Arrivals are at best Poisson, so the spread cannot be below sqrt(median).
	v.Score = (med - v.Observed) / math.Max(scale, math.Max(math.Sqrt(med), 1))
	v.Outlier = v.Score > d.cfg.Threshold && v.Observed*d.cfg.MinRatio < med
}

// Raw is one stored rollup bucket. Empty buckets must be present, with a nil
// sketch, so that position corresponds to time.
type Raw struct {
	T      int64
	Count  uint64
	Bad    uint64
	Sketch *sketch.Sketch
}

// targetCount is how many requests a bucket should hold before a percentile
// of it means much.
const targetCount = 12

var widths = []int{1, 2, 3, 6}

// Judge runs a detector over the whole history of one series and returns a
// verdict per raw bucket. Alert evaluation calls it afresh each time with
// stored rollups, so there is no detector state to lose on restart.
//
// A quiet endpoint is judged on wider buckets: the median of five requests is
// mostly noise, and merging sketches trades reaction time for a usable sample.
// A wide bucket speaks only once complete, and its verdict stands until the
// next one.
func Judge(c Config, raw []Raw) []Verdict {
	width := 1
	if c.Metric == Latency {
		width = chooseWidth(raw)
		// Wide buckets are steadier, so fewer of them make a baseline.
		c.MinBaseline = max(c.MinBaseline/width, 8)
	}
	out := make([]Verdict, len(raw))
	d := New(c)
	var last Verdict
	for i := 0; i < len(raw); i += width {
		end := i + width
		if end > len(raw) {
			for j := i; j < len(raw); j++ {
				out[j] = last
			}
			break
		}
		p := Point{T: raw[i].T}
		sk := raw[i].Sketch
		if width > 1 {
			sk = sketch.New()
		}
		for _, r := range raw[i:end] {
			p.Count += r.Count
			p.Bad += r.Bad
			if width > 1 {
				sk.Merge(r.Sketch)
			}
		}
		if sk != nil && c.Metric == Latency {
			p.Value, p.Mid = sk.Quantile(tailQuantile(p.Count)), sk.Quantile(.5)
		}
		for j := i; j < end-1; j++ {
			out[j] = last
		}
		last = d.Push(p)
		out[end-1] = last
	}
	return out
}

// tailQuantile is .95 when the sample supports it. Below 30 requests the p95
// is simply the slowest one, and a single stray request would condemn the
// bucket, so the quantile drops until at least one request lies above it.
func tailQuantile(n uint64) float64 {
	if n == 0 {
		return .95
	}
	return min(.95, max((float64(n)-1.5)/float64(n), .5))
}

func chooseWidth(raw []Raw) int {
	var counts []float64
	for _, r := range raw {
		if r.Count > 0 {
			counts = append(counts, float64(r.Count))
		}
	}
	typical := median(counts)
	for _, w := range widths {
		if typical*float64(w) >= targetCount {
			return w
		}
	}
	return widths[len(widths)-1]
}

// anomaly-eval measures the anomaly detector on labelled simulated incidents
// and prints the numbers quoted in the README.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"sort"

	"github.com/Nishan3411/traceflow/internal/anomaly"
)

func main() {
	first := flag.Uint64("seed", 1000, "first random seed")
	seeds := flag.Int("seeds", 10, "number of seeds")
	buckets := flag.Int("buckets", 8640, "10 s buckets per series (8640 is one day)")
	asJSON := flag.Bool("json", false, "print JSON")
	flag.Parse()

	type key struct {
		metric anomaly.Metric
		method string
	}
	scores := map[key]*anomaly.Score{}
	for i := range *seeds {
		for _, s := range anomaly.Simulate(*first+uint64(i), *buckets) {
			for method, flags := range map[string][]bool{
				"robust":  anomaly.Flags(anomaly.Judge(anomaly.Default(s.Metric), s.Buckets)),
				"3-sigma": anomaly.ThreeSigma(s, 120),
			} {
				for _, m := range []anomaly.Metric{s.Metric, "all"} {
					k := key{m, method}
					if scores[k] == nil {
						scores[k] = &anomaly.Score{}
					}
					scores[k].Evaluate(s, flags, 6)
				}
			}
		}
	}
	keys := make([]key, 0, len(scores))
	for k, s := range scores {
		s.Finish()
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].metric != keys[j].metric {
			return keys[i].metric < keys[j].metric
		}
		return keys[i].method > keys[j].method
	})
	if *asJSON {
		out := map[string]*anomaly.Score{}
		for k, s := range scores {
			out[string(k.metric)+"/"+k.method] = s
		}
		json.NewEncoder(os.Stdout).Encode(out)
		return
	}
	fmt.Printf("%d seeds from %d, %.0f series-days\n\n", *seeds, *first, scores[key{"all", "robust"}].SeriesDays)
	fmt.Printf("%-11s %-8s %10s %9s %7s %8s %10s %14s %8s\n", "metric", "method", "incidents", "detected", "recall", "false", "precision", "false/ser-day", "delay")
	for _, k := range keys {
		s := scores[k]
		fmt.Printf("%-11s %-8s %10d %9d %6.1f%% %8d %9.1f%% %14.2f %7.0fs\n", k.metric, k.method, s.Incidents, s.Detected, 100*s.Recall, s.FalseAlarms, 100*s.Precision, s.FalsePerDay, s.MedianDelay*10)
	}
	for _, k := range keys {
		if k.method == "robust" && k.metric != "all" && len(scores[k].Missed) > 0 {
			fmt.Printf("\nmissed %s incidents: %v", k.metric, scores[k].Missed)
		}
	}
	fmt.Println()
}

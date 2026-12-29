// Package telemetry holds TraceFlow's own Prometheus metrics.
package telemetry

import (
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
)

type Metrics struct {
	Registry *prometheus.Registry

	Ingested    *prometheus.CounterVec // signal, result
	Requests    *prometheus.CounterVec // protocol, signal, code
	WriteTime   prometheus.Histogram
	BatchSize   prometheus.Histogram
	QueueItems  prometheus.Gauge
	APITime     *prometheus.HistogramVec // route, code
	Alerts      *prometheus.GaugeVec     // state
	Notify      *prometheus.CounterVec   // channel, result
	Evaluations prometheus.Counter
	Streams     prometheus.Gauge
	StoreBytes  prometheus.Gauge
	Unpaired    prometheus.Gauge
	Maintained  *prometheus.CounterVec // what
}

func New() *Metrics {
	r := prometheus.NewRegistry()
	r.MustRegister(collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))
	cv := func(name, help string, labels ...string) *prometheus.CounterVec {
		c := prometheus.NewCounterVec(prometheus.CounterOpts{Namespace: "traceflow", Name: name, Help: help}, labels)
		r.MustRegister(c)
		return c
	}
	g := func(name, help string) prometheus.Gauge {
		c := prometheus.NewGauge(prometheus.GaugeOpts{Namespace: "traceflow", Name: name, Help: help})
		r.MustRegister(c)
		return c
	}
	h := func(name, help string, buckets []float64) prometheus.Histogram {
		c := prometheus.NewHistogram(prometheus.HistogramOpts{Namespace: "traceflow", Name: name, Help: help, Buckets: buckets})
		r.MustRegister(c)
		return c
	}
	m := &Metrics{
		Registry:    r,
		Ingested:    cv("ingested_total", "Telemetry records by signal and result (stored, duplicate, rejected, dropped).", "signal", "result"),
		Requests:    cv("otlp_requests_total", "OTLP export requests.", "protocol", "signal", "code"),
		WriteTime:   h("store_write_seconds", "Duration of one storage transaction.", prometheus.ExponentialBuckets(.001, 2, 13)),
		BatchSize:   h("store_batch_records", "Records per storage transaction.", prometheus.ExponentialBuckets(1, 4, 9)),
		QueueItems:  g("ingest_queue_records", "Records accepted but not yet written."),
		Notify:      cv("notifications_total", "Alert notification attempts.", "channel", "result"),
		Streams:     g("event_streams", "Open live-update connections."),
		StoreBytes:  g("store_bytes", "Bytes in use by the telemetry database."),
		Unpaired:    g("edges_unpaired", "Calls whose other side never reported."),
		Maintained:  cv("maintenance_rows_total", "Rows removed or merged by maintenance.", "what"),
		Evaluations: prometheus.NewCounter(prometheus.CounterOpts{Namespace: "traceflow", Name: "rule_evaluations_total", Help: "Alert rule evaluations."}),
		APITime: prometheus.NewHistogramVec(prometheus.HistogramOpts{Namespace: "traceflow", Name: "api_request_seconds",
			Help: "API request duration.", Buckets: prometheus.ExponentialBuckets(.001, 2.5, 10)}, []string{"route", "code"}),
		Alerts: prometheus.NewGaugeVec(prometheus.GaugeOpts{Namespace: "traceflow", Name: "alerts", Help: "Current alerts by state."}, []string{"state"}),
	}
	r.MustRegister(m.Evaluations, m.APITime, m.Alerts)
	return m
}

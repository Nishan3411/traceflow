// Package store defines the contract between TraceFlow and its telemetry
// database. The shipped implementation is embedded SQLite (package sqlite);
// everything above this interface is unaware of that.
package store

import (
	"context"
	"errors"

	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/sketch"
)

var ErrNotFound = errors.New("not found")

// Batch is written atomically, together with every aggregate derived from it.
type Batch struct {
	Spans   []*model.Span
	Logs    []*model.Log
	Metrics []*model.MetricPoint
}

func (b *Batch) Len() int { return len(b.Spans) + len(b.Logs) + len(b.Metrics) }

// Written describes a committed batch. Duplicates are spans that were already
// stored, which happens when an exporter retries a request.
type Written struct {
	Spans      int
	Duplicates int
	Logs       int
	Metrics    int
	Dropped    int // metric points refused by the series limit
	NewErrors  []ErrorGroup
}

// RollupKind selects a family of pre-aggregated series.
type RollupKind int

const (
	RollupEndpoint RollupKind = iota + 1 // key: service, operation (entry spans)
	RollupDB                             // key: service, statement hash
	RollupEdge                           // key: caller, callee, protocol
	RollupError                          // key: service, error fingerprint
)

// RollupQuery reads aggregates. Empty key fields match anything. Step groups
// buckets into coarser ones; zero returns one row per key for the whole range.
type RollupQuery struct {
	Kind       RollupKind
	From, To   int64 // ns, half open
	Step       int64 // ns
	K1, K2, K3 string
	// MergeK2 folds all K2 values together, for service-level totals.
	MergeK2 bool
}

type Rollup struct {
	Bucket     int64
	K1, K2, K3 string
	Count      uint64
	Errors     uint64
	SumNS      float64
	MinNS      int64
	MaxNS      int64
	Sketch     *sketch.Sketch // durations in milliseconds
	Exemplar   model.TraceID  // trace of the slowest request
}

func (r *Rollup) ErrorRate() float64 {
	if r.Count == 0 {
		return 0
	}
	return float64(r.Errors) / float64(r.Count)
}

func (r *Rollup) MeanMS() float64 {
	if r.Count == 0 {
		return 0
	}
	return r.SumNS / float64(r.Count) / 1e6
}

type TraceQuery struct {
	From, To      int64
	Service, Op   string // of any entry span in the trace
	MinDurationNS int64
	MaxDurationNS int64
	ErrorsOnly    bool
	SortSlowest   bool
	Limit         int
	BeforeNS      int64 // keyset cursor for newest-first paging
	Spread        bool  // an even sample of the whole window in place of the newest
}

type TraceSummary struct {
	TraceID     model.TraceID `json:"trace_id"`
	StartNS     int64         `json:"start_ns"`
	DurationNS  int64         `json:"duration_ns"`
	RootService string        `json:"root_service"`
	RootOp      string        `json:"root_op"`
	Spans       int           `json:"spans"`
	Errors      int           `json:"errors"`
	Services    []string      `json:"services"`
	Complete    bool          `json:"complete"` // the root span has arrived
}

// EntryRef locates one request into an endpoint.
type EntryRef struct {
	TraceID    model.TraceID
	SpanID     model.SpanID
	StartNS    int64
	DurationNS int64
	Error      bool
}

type LogQuery struct {
	From, To    int64
	Service     string
	MinSeverity int
	Contains    string
	TraceID     model.TraceID
	Limit       int
	BeforeNS    int64
}

// LogBucket counts log lines in one interval, by the severity ranges of
// OpenTelemetry: warnings from 13, errors from 17.
type LogBucket struct {
	Bucket int64 `json:"t"`
	Count  int64 `json:"count"`
	Warn   int64 `json:"warn"`
	Error  int64 `json:"error"`
}

type ErrorGroup struct {
	Fingerprint string `json:"fingerprint"`
	Service     string `json:"service"`
	Op          string `json:"op"`
	Type        string `json:"type"`
	Message     string `json:"message"`
	Stack       string `json:"stack,omitempty"`
	Count       int64  `json:"count"`
	FirstSeenNS int64  `json:"first_seen_ns"`
	LastSeenNS  int64  `json:"last_seen_ns"`
	SampleTrace string `json:"sample_trace,omitempty"`
	SampleSpan  string `json:"sample_span,omitempty"`
	Status      string `json:"status"` // open, resolved, ignored
	Regressed   bool   `json:"regressed"`
}

type Statement struct {
	Hash, System, Text, Op string
}

// NPlusOne is a query that one operation repeats in a sequential loop.
type NPlusOne struct {
	Service     string  `json:"service"`
	Op          string  `json:"op"` // the span that issued the queries
	Hash        string  `json:"hash"`
	Statement   string  `json:"statement"`
	Traces      int64   `json:"traces"`
	AvgRepeats  float64 `json:"avg_repeats"`
	MaxRepeats  int64   `json:"max_repeats"`
	AvgTotalMS  float64 `json:"avg_total_ms"` // time per trace spent in the loop
	FirstSeenNS int64   `json:"first_seen_ns"`
	LastSeenNS  int64   `json:"last_seen_ns"`
	SampleTrace string  `json:"sample_trace"`
}

type MetricInfo struct {
	Name     string   `json:"name"`
	Unit     string   `json:"unit"`
	Type     string   `json:"type"`
	Series   int      `json:"series"`
	Services []string `json:"services"`
}

type MetricQuery struct {
	Name, Service, Host string
	From, To, Step      int64
}

type MetricSeries struct {
	Service string         `json:"service"`
	Host    string         `json:"host"`
	Type    string         `json:"type"`
	Unit    string         `json:"unit"`
	Attrs   map[string]any `json:"attrs"`
	Points  []MetricValue  `json:"points"`
}

// MetricValue aggregates one bucket. For counters Sum is the increase during
// the bucket; for gauges it is the total of the samples.
type MetricValue struct {
	Bucket int64   `json:"t"`
	Count  uint64  `json:"count"`
	Avg    float64 `json:"avg"`
	Min    float64 `json:"min"`
	Max    float64 `json:"max"`
	Last   float64 `json:"last"`
	Sum    float64 `json:"sum"`
	P50    float64 `json:"p50,omitempty"`
	P95    float64 `json:"p95,omitempty"`
	P99    float64 `json:"p99,omitempty"`
}

type Stats struct {
	Spans, Traces, Logs, Series, Rollups int64
	Bytes                                int64
	EdgesUnpaired                        int64
}

type MaintenanceReport struct {
	SpansDeleted, LogsDeleted, RollupsCompacted, RollupsDeleted int64
}

type Store interface {
	Write(ctx context.Context, b *Batch) (Written, error)
	// Settle writes pending service edges and N+1 candidates.
	Settle(ctx context.Context, nowNS int64) error
	// Maintain applies retention and downsampling.
	Maintain(ctx context.Context, nowNS int64) (MaintenanceReport, error)

	Trace(ctx context.Context, id model.TraceID) ([]*model.Span, error)
	SearchTraces(ctx context.Context, q TraceQuery) ([]TraceSummary, error)
	Entries(ctx context.Context, service, op string, from, to int64, limit int) ([]EntryRef, error)
	Rollups(ctx context.Context, q RollupQuery) ([]Rollup, error)
	Logs(ctx context.Context, q LogQuery) ([]model.Log, error)
	// LogVolume counts the lines that Logs would return without a limit.
	LogVolume(ctx context.Context, q LogQuery, step int64) ([]LogBucket, error)

	Errors(ctx context.Context, service, status string, from int64, limit int) ([]ErrorGroup, error)
	Error(ctx context.Context, fingerprint string) (ErrorGroup, error)
	SetErrorStatus(ctx context.Context, fingerprint, status string, nowNS int64) error
	Statements(ctx context.Context, hashes []string) (map[string]Statement, error)
	NPlusOnes(ctx context.Context, service string, from int64) ([]NPlusOne, error)

	Metrics(ctx context.Context, service string) ([]MetricInfo, error)
	MetricSeries(ctx context.Context, q MetricQuery) ([]MetricSeries, error)

	// BucketNS is the width of the finest rollup.
	BucketNS() int64
	Stats(ctx context.Context) (Stats, error)
	Close() error
}

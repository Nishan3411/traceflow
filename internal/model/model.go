// Package model holds the storage-neutral telemetry types that flow through
// TraceFlow: decoded from OTLP, enriched by ingest, persisted by a store and
// read back by the analysis packages.
package model

import (
	"encoding/hex"
	"errors"
	"time"
)

type TraceID [16]byte
type SpanID [8]byte

func (t TraceID) IsZero() bool   { return t == TraceID{} }
func (s SpanID) IsZero() bool    { return s == SpanID{} }
func (t TraceID) String() string { return hex.EncodeToString(t[:]) }
func (s SpanID) String() string  { return hex.EncodeToString(s[:]) }

func (t TraceID) MarshalText() ([]byte, error) { return []byte(t.String()), nil }

// MarshalText renders the zero ID (no parent) as an empty string.
func (s SpanID) MarshalText() ([]byte, error) {
	if s.IsZero() {
		return nil, nil
	}
	return []byte(s.String()), nil
}

var ErrBadID = errors.New("malformed trace or span id")

func ParseTraceID(s string) (TraceID, error) {
	var t TraceID
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != 16 {
		return t, ErrBadID
	}
	copy(t[:], b)
	return t, nil
}

// SpanKind matches the OTLP enum values.
type SpanKind uint8

const (
	KindUnspecified SpanKind = iota
	KindInternal
	KindServer
	KindClient
	KindProducer
	KindConsumer
)

func (k SpanKind) String() string {
	switch k {
	case KindInternal:
		return "internal"
	case KindServer:
		return "server"
	case KindClient:
		return "client"
	case KindProducer:
		return "producer"
	case KindConsumer:
		return "consumer"
	}
	return "unspecified"
}

func (k SpanKind) MarshalText() ([]byte, error) { return []byte(k.String()), nil }

type Event struct {
	TimeNS int64          `json:"time_ns"`
	Name   string         `json:"name"`
	Attrs  map[string]any `json:"attrs,omitempty"`
}

// Link points at a causally related span in another trace, for example the
// producers of a batch that one consumer span handles.
type Link struct {
	TraceID TraceID `json:"trace_id"`
	SpanID  SpanID  `json:"span_id"`
}

// Resource describes the process that produced telemetry. It is shared by
// every span of an export, so it is stored once and referenced by ID.
type Resource struct {
	ID    string         `json:"id"`
	Attrs map[string]any `json:"attrs"`
}

// Span is one unit of work. The fields below Attrs are derived once at ingest
// so that queries and rollups never have to re-interpret raw attributes.
type Span struct {
	TraceID    TraceID        `json:"trace_id"`
	SpanID     SpanID         `json:"span_id"`
	ParentID   SpanID         `json:"parent_id"`
	Name       string         `json:"name"`
	Kind       SpanKind       `json:"kind"`
	StartNS    int64          `json:"start_ns"`
	DurationNS int64          `json:"duration_ns"`
	Error      bool           `json:"error"`
	StatusMsg  string         `json:"status_msg,omitempty"`
	Attrs      map[string]any `json:"attrs,omitempty"`
	Events     []Event        `json:"events,omitempty"`

	Links []Link `json:"links,omitempty"`

	Service  string    `json:"service"`
	Host     string    `json:"host,omitempty"`
	Resource *Resource `json:"resource,omitempty"`
	// Op is the low-cardinality operation: "GET /orders/{id}" for servers,
	// "SELECT orders" for databases, otherwise the span name.
	Op          string `json:"op"`
	DBSystem    string `json:"db_system,omitempty"`
	DBStatement string `json:"db_statement,omitempty"` // normalised, literals removed
	DBHash      string `json:"db_hash,omitempty"`
	Peer        string `json:"peer,omitempty"` // server.address of the callee
}

func (s *Span) EndNS() int64 { return s.StartNS + s.DurationNS }

// IsEntry reports whether the span is a request entering a service. Endpoint
// RED metrics count only entry spans, so internal spans never inflate rates.
func (s *Span) IsEntry() bool {
	return s.Kind == KindServer || s.Kind == KindConsumer
}

type Log struct {
	TimeNS   int64          `json:"time_ns"`
	Service  string         `json:"service"`
	Host     string         `json:"host,omitempty"`
	Severity int            `json:"severity"`
	SevText  string         `json:"severity_text"`
	Body     string         `json:"body"`
	Attrs    map[string]any `json:"attrs,omitempty"`
	TraceID  TraceID        `json:"trace_id"`
	SpanID   SpanID         `json:"span_id"`
}

type MetricType uint8

const (
	MetricGauge MetricType = iota + 1
	MetricSum
	MetricHistogram
)

func (t MetricType) String() string {
	names := [...]string{"unknown", "gauge", "sum", "histogram"}
	if int(t) >= len(names) {
		return names[0]
	}
	return names[t]
}

// MetricPoint is one decoded sample. Cumulative counters and histograms keep
// StartNS so that ingest can turn them into deltas and notice process resets.
type MetricPoint struct {
	Name       string
	Unit       string
	Type       MetricType
	Service    string
	Host       string
	Attrs      map[string]any
	StartNS    int64
	TimeNS     int64
	Monotonic  bool
	Cumulative bool

	Value float64 // gauge or sum

	// Histogram: Counts[i] observations around the representative Values[i].
	Count  uint64
	Sum    float64
	Values []float64
	Counts []uint64
}

func NS(t time.Time) int64 { return t.UnixNano() }

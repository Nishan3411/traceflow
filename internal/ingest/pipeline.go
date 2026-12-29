// Package ingest accepts OTLP exports, queues them and writes them in batches.
package ingest

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Nishan3411/traceflow/internal/store"
	"github.com/Nishan3411/traceflow/internal/telemetry"
)

// ErrBusy asks the client to retry later. OTLP exporters do so on HTTP 429 and
// gRPC UNAVAILABLE, so a burst is delayed at the sender instead of being lost.
var ErrBusy = errors.New("ingest queue is full")

type Options struct {
	QueueRecords  int           // refuse new work beyond this many waiting records
	BatchRecords  int           // write as soon as this many are waiting
	FlushInterval time.Duration // or once the oldest has waited this long
}

// Pipeline groups many small exports into few transactions. Acknowledged data
// waits in memory for at most FlushInterval plus one write, which is what a
// crash of the process can lose. A normal shutdown drains the queue.
type Pipeline struct {
	opt     Options
	st      store.Store
	m       *telemetry.Metrics
	log     *slog.Logger
	onWrite func(store.Written)

	ch      chan *store.Batch
	waiting atomic.Int64
	mu      sync.RWMutex // held for reading while sending, so Close is safe
	closed  bool
	done    chan struct{}
}

func New(st store.Store, m *telemetry.Metrics, log *slog.Logger, opt Options, onWrite func(store.Written)) *Pipeline {
	if opt.QueueRecords <= 0 {
		opt.QueueRecords = 200_000
	}
	if opt.BatchRecords <= 0 {
		opt.BatchRecords = 8_000
	}
	if opt.FlushInterval <= 0 {
		opt.FlushInterval = 200 * time.Millisecond
	}
	p := &Pipeline{opt: opt, st: st, m: m, log: log, onWrite: onWrite, ch: make(chan *store.Batch, 4096), done: make(chan struct{})}
	go p.run()
	return p
}

func (p *Pipeline) Submit(b *store.Batch) error {
	n := int64(b.Len())
	if n == 0 {
		return nil
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	if p.closed {
		return ErrBusy
	}
	if p.waiting.Add(n) > int64(p.opt.QueueRecords) && p.waiting.Load() != n { // one oversized batch may pass alone
		p.waiting.Add(-n)
		return ErrBusy
	}
	select {
	case p.ch <- b:
		return nil
	default:
		p.waiting.Add(-n)
		return ErrBusy
	}
}

// Waiting is the number of accepted records not yet written.
func (p *Pipeline) Waiting() int64 { return p.waiting.Load() }

func (p *Pipeline) run() {
	defer close(p.done)
	var acc store.Batch
	timer := time.NewTimer(time.Hour)
	timer.Stop()
	flush := func() {
		timer.Stop()
		if n := acc.Len(); n > 0 {
			p.write(&acc)
			p.waiting.Add(-int64(n))
			acc = store.Batch{}
		}
		p.m.QueueItems.Set(float64(p.waiting.Load()))
	}
	for {
		select {
		case b, ok := <-p.ch:
			if !ok {
				flush()
				return
			}
			if acc.Len() == 0 {
				timer.Reset(p.opt.FlushInterval)
			}
			acc.Spans = append(acc.Spans, b.Spans...)
			acc.Logs = append(acc.Logs, b.Logs...)
			acc.Metrics = append(acc.Metrics, b.Metrics...)
			if acc.Len() >= p.opt.BatchRecords {
				flush()
			}
		case <-timer.C:
			flush()
		}
	}
}

func (p *Pipeline) write(b *store.Batch) {
	start := time.Now()
	var w store.Written
	var err error
	for attempt := range 4 {
		if w, err = p.st.Write(context.Background(), b); err == nil {
			break
		}
		p.log.Warn("storage write failed", "attempt", attempt+1, "error", err)
		time.Sleep(time.Duration(50<<attempt) * time.Millisecond)
	}
	p.m.WriteTime.Observe(time.Since(start).Seconds())
	p.m.BatchSize.Observe(float64(b.Len()))
	if err != nil {
		p.log.Error("batch dropped after retries", "records", b.Len(), "error", err)
		p.m.Ingested.WithLabelValues("spans", "dropped").Add(float64(len(b.Spans)))
		p.m.Ingested.WithLabelValues("logs", "dropped").Add(float64(len(b.Logs)))
		p.m.Ingested.WithLabelValues("metrics", "dropped").Add(float64(len(b.Metrics)))
		return
	}
	p.m.Ingested.WithLabelValues("spans", "stored").Add(float64(w.Spans))
	p.m.Ingested.WithLabelValues("spans", "duplicate").Add(float64(w.Duplicates))
	p.m.Ingested.WithLabelValues("logs", "stored").Add(float64(w.Logs))
	p.m.Ingested.WithLabelValues("metrics", "stored").Add(float64(w.Metrics))
	p.m.Ingested.WithLabelValues("metrics", "dropped").Add(float64(w.Dropped))
	if p.onWrite != nil {
		p.onWrite(w)
	}
}

// Close stops accepting work and returns once everything accepted is written.
func (p *Pipeline) Close() {
	p.mu.Lock()
	if !p.closed {
		p.closed = true
		close(p.ch)
	}
	p.mu.Unlock()
	<-p.done
}

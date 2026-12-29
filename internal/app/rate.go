package app

import (
	"context"
	"sync"
	"time"

	"github.com/Nishan3411/traceflow/internal/hub"
	"github.com/Nishan3411/traceflow/internal/store"
)

// rate accumulates what was written between two live ticks.
type rate struct {
	mu                   sync.Mutex
	spans, logs, metrics int
}

func (r *rate) add(w store.Written) {
	r.mu.Lock()
	r.spans += w.Spans
	r.logs += w.Logs
	r.metrics += w.Metrics
	r.mu.Unlock()
}

func (r *rate) take() (s, l, m int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, l, m = r.spans, r.logs, r.metrics
	r.spans, r.logs, r.metrics = 0, 0, 0
	return
}

// ticker tells browsers how much arrived, which is also their cue to refresh.
func ticker(ctx context.Context, h *hub.Hub, r *rate) {
	const every = 2 * time.Second
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			s, l, m := r.take()
			h.Publish("tick", map[string]any{"t": now.UnixMilli(), "spans_per_s": float64(s) / every.Seconds(), "logs_per_s": float64(l) / every.Seconds(), "metrics_per_s": float64(m) / every.Seconds()})
		}
	}
}

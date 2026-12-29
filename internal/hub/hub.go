// Package hub fans live events out to connected browsers.
package hub

import "sync"

type Event struct {
	Type string
	Data any
}

// Hub never blocks a publisher: a subscriber that cannot keep up loses its
// oldest events. Events are hints to refetch, so a lost one costs freshness
// and not correctness.
type Hub struct {
	mu   sync.Mutex
	subs map[chan Event]struct{}
}

func New() *Hub { return &Hub{subs: map[chan Event]struct{}{}} }

func (h *Hub) Subscribe() (<-chan Event, func()) {
	ch := make(chan Event, 64)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	h.mu.Unlock()
	return ch, func() {
		h.mu.Lock()
		delete(h.subs, ch)
		h.mu.Unlock()
	}
}

func (h *Hub) Publish(typ string, data any) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		for {
			select {
			case ch <- Event{typ, data}:
			default:
				select {
				case <-ch:
				default:
				}
				continue
			}
			break
		}
	}
}

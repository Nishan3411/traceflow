package sqlite

import (
	"context"
	"time"

	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/sketch"
	"github.com/Nishan3411/traceflow/internal/store"
)

// Service edges come from pairs of spans: a client span in one service and the
// server span it caused in another. The two arrive in different requests, in
// either order, so each side waits in memory for the other. A server span whose
// parent was not a client span is resolved from the database once it expires.

type spanRef struct {
	trace model.TraceID
	span  model.SpanID
}

type callSide struct {
	service string
	durNS   int64
	endNS   int64
	err     bool
	proto   string
	peer    string
	seen    int64 // wall clock, ns
	paired  bool
}

type edgeState struct {
	clients map[spanRef]*callSide // outgoing calls by their own ID
	servers map[spanRef]*callSide // incoming calls by parent ID
	ready   rollupByName
}

type edgeKey struct {
	bucket                int64
	caller, callee, proto string
}

type rollupByName map[edgeKey]*agg

func newEdgeState() edgeState {
	return edgeState{map[spanRef]*callSide{}, map[spanRef]*callSide{}, rollupByName{}}
}

const maxPending = 200_000 // per side; beyond it new spans are counted as unpaired

type loopKey struct {
	trace  model.TraceID
	parent model.SpanID
	hash   string
}

type loop struct {
	service     string
	n           int64
	sumNS       int64
	first, last int64
	seen        int64
}

func protocolOf(sp *model.Span) string {
	for _, k := range []string{"rpc.system", "rpc.system.name", "messaging.system", "messaging.system.name"} {
		if v, ok := sp.Attrs[k].(string); ok {
			return v
		}
	}
	if sp.Kind == model.KindConsumer || sp.Kind == model.KindProducer {
		return "messaging"
	}
	return "http"
}

// observe records call sides and repeated queries of newly stored spans.
func (s *Store) observe(spans []*model.Span) {
	now := time.Now().UnixNano()
	e := &s.edges
	for _, sp := range spans {
		switch {
		case sp.DBSystem != "":
			e.add(s, sp.Service, sp.DBSystem+dbName(sp), "db", sp)
			if !sp.ParentID.IsZero() {
				k := loopKey{sp.TraceID, sp.ParentID, sp.DBHash}
				l := s.loops[k]
				if l == nil {
					if len(s.loops) >= maxPending {
						continue
					}
					l = &loop{service: sp.Service, first: sp.StartNS, last: sp.EndNS()}
					s.loops[k] = l
				}
				l.n++
				l.sumNS += sp.DurationNS
				l.first, l.last, l.seen = min(l.first, sp.StartNS), max(l.last, sp.EndNS()), now
			}
		case sp.Kind == model.KindClient || sp.Kind == model.KindProducer:
			k := spanRef{sp.TraceID, sp.SpanID}
			c := side(sp, now)
			if srv := e.servers[k]; srv != nil {
				e.pair(s, c, srv.service)
				delete(e.servers, k)
				c.paired = true
			}
			if len(e.clients) < maxPending { // kept: one producer may have several consumers
				e.clients[k] = c
			} else if !c.paired {
				s.unpaired.Add(1)
			}
		case sp.IsEntry() && !sp.ParentID.IsZero():
			k := spanRef{sp.TraceID, sp.ParentID}
			if c := e.clients[k]; c != nil {
				e.pair(s, c, sp.Service)
				c.paired = true
			} else if len(e.servers) < maxPending {
				e.servers[k] = side(sp, now)
			} else {
				s.unpaired.Add(1)
			}
		}
	}
}

func dbName(sp *model.Span) string {
	for _, k := range []string{"db.namespace", "db.name"} {
		if v, ok := sp.Attrs[k].(string); ok && v != "" {
			return ":" + v
		}
	}
	return ""
}

func side(sp *model.Span, now int64) *callSide {
	return &callSide{service: sp.Service, durNS: sp.DurationNS, endNS: sp.EndNS(), err: sp.Error, proto: protocolOf(sp), peer: sp.Peer, seen: now}
}

func (e *edgeState) pair(s *Store, caller *callSide, callee string) {
	if caller.service == callee {
		return
	}
	k := edgeKey{floor(caller.endNS, int64(s.opt.Bucket)), caller.service, callee, caller.proto}
	e.at(k).add(caller.durNS, caller.err, model.TraceID{})
}

func (e *edgeState) add(s *Store, caller, callee, proto string, sp *model.Span) {
	e.at(edgeKey{floor(sp.EndNS(), int64(s.opt.Bucket)), caller, callee, proto}).add(sp.DurationNS, sp.Error, sp.TraceID)
}

func (e *edgeState) at(k edgeKey) *agg {
	a := e.ready[k]
	if a == nil {
		a = &agg{sk: sketch.New()}
		e.ready[k] = a
	}
	return a
}

// Settle writes finished edges and N+1 findings, and expires old state. The
// data involved is advisory: a crash loses at most the unsettled seconds of
// the service map, never spans or latency rollups.
func (s *Store) Settle(ctx context.Context, nowNS int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, err := s.begin(ctx)
	if err != nil {
		return err
	}
	e := &s.edges
	cutoff := nowNS - int64(s.opt.EdgeTTL)
	for k, srv := range e.servers {
		if srv.seen > cutoff {
			continue
		}
		delete(e.servers, k)
		var svc, dur, start int64
		var isErr bool
		if t.get("SELECT service, dur_ns, start_ns, error FROM spans WHERE trace_id=? AND span_id=?", []any{k.trace[:], k.span[:]}, &svc, &dur, &start, &isErr) {
			e.pair(s, &callSide{service: s.name(svc), durNS: dur, endNS: start + dur, err: isErr, proto: srv.proto}, srv.service)
		} else {
			s.unpaired.Add(1)
		}
	}
	for k, c := range e.clients {
		if c.seen > cutoff {
			continue
		}
		delete(e.clients, k)
		if !c.paired && c.peer != "" { // no telemetry from the other side: an external dependency
			ext := edgeKey{floor(c.endNS, int64(s.opt.Bucket)), c.service, c.peer, "external"}
			e.at(ext).add(c.durNS, c.err, k.trace)
		}
	}
	set := rollupSet{}
	for k, a := range e.ready {
		set[rollupKey{store.RollupEdge, k.bucket, t.nameID(k.caller), t.nameID(k.callee), t.nameID(k.proto)}] = a
	}
	t.saveRollups(set, int64(s.opt.Bucket))

	idle := nowNS - int64(s.opt.NPlusOneIdle)
	for k, l := range s.loops {
		if l.seen > idle {
			continue
		}
		delete(s.loops, k)
		// A loop is sequential: the queries add up to no more than the time
		// they span. A parallel fan-out of equal queries is not N+1.
		if l.n < int64(s.opt.NPlusOneMin) || float64(l.sumNS) > 1.2*float64(l.last-l.first) {
			continue
		}
		var svc, op int64
		if !t.get("SELECT service, op FROM spans WHERE trace_id=? AND span_id=?", []any{k.trace[:], k.parent[:]}, &svc, &op) {
			svc, op = t.nameID(l.service), t.nameID("(unknown caller)")
		}
		t.exec(`INSERT INTO nplusone(service, op, hash, traces, repeats, max_repeats, total_ns, first_seen, last_seen, sample)
			VALUES (?1,?2,?3,1,?4,?4,?5,?6,?7,?8) ON CONFLICT DO UPDATE SET traces=traces+1, repeats=repeats+?4,
			max_repeats=max(max_repeats,?4), total_ns=total_ns+?5, first_seen=min(first_seen,?6), last_seen=max(last_seen,?7), sample=?8`,
			svc, op, k.hash, l.n, l.sumNS, l.first, l.last, k.trace[:])
	}
	err = t.finish()
	e.ready = rollupByName{}
	return err
}

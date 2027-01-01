package api

import (
	"encoding/json"
	"net/http"

	"github.com/Nishan3411/traceflow/internal/control"
	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/store"
)

// distribution returns how response times were spread: pairs of milliseconds
// and requests, straight from the merged sketch behind the percentiles.
func (s *Server) distribution(r *http.Request) (any, error) {
	from, to, _, err := s.window(r)
	if err != nil {
		return nil, err
	}
	q := r.URL.Query()
	if q.Get("service") == "" {
		return nil, bad("service is required")
	}
	rows, err := s.Store.Rollups(r.Context(), store.RollupQuery{Kind: store.RollupEndpoint, From: from, To: to,
		K1: q.Get("service"), K2: q.Get("op"), MergeK2: q.Get("op") == ""})
	if err != nil {
		return nil, err
	}
	out := map[string]any{"buckets": [][2]float64{}, "count": 0}
	if len(rows) > 0 {
		x := toRED(&rows[0], 1)
		out = map[string]any{"buckets": nonNil(rows[0].Sketch.Buckets()), "count": x.Count, "p50": x.P50, "p95": x.P95, "p99": x.P99}
	}
	return out, nil
}

func (s *Server) logQuery(r *http.Request) (lq store.LogQuery, step int64, err error) {
	from, to, step, err := s.window(r)
	if err != nil {
		return lq, 0, err
	}
	q := r.URL.Query()
	lq = store.LogQuery{From: from, To: to, Service: q.Get("service"), Contains: q.Get("q")}
	if lq.MinSeverity, err = intParam(r, "severity", 0); err != nil {
		return lq, 0, err
	}
	if t := q.Get("trace"); t != "" {
		if lq.TraceID, err = model.ParseTraceID(t); err != nil {
			return lq, 0, bad("a trace id has 32 hexadecimal digits")
		}
	}
	return lq, step, nil
}

// logVolume counts the lines that match the filters of logs, per bucket.
func (s *Server) logVolume(r *http.Request) (any, error) {
	lq, step, err := s.logQuery(r)
	if err != nil {
		return nil, err
	}
	v, err := s.Store.LogVolume(r.Context(), lq, step)
	for i := range v {
		v[i].Bucket /= 1e6
	}
	return map[string]any{"from": ms(lq.From), "to": ms(lq.To), "step": ms(step), "buckets": nonNil(v)}, err
}

func (s *Server) saveDashboard(r *http.Request) (any, error) {
	var in struct {
		Name string          `json:"name"`
		Body json.RawMessage `json:"body"`
	}
	if err := decode(r, &in); err != nil {
		return nil, err
	}
	x := control.Dashboard{Name: in.Name, Body: in.Body}
	if r.Method == http.MethodPut {
		id, err := pathID(r)
		if err != nil {
			return nil, err
		}
		x.ID = id
	}
	return wrap("dashboard")(s.DB.SaveDashboard(x))
}

func (s *Server) deleteDashboard(r *http.Request) (any, error) {
	id, err := pathID(r)
	if err != nil {
		return nil, err
	}
	return map[string]bool{"ok": true}, s.DB.DeleteDashboard(id)
}

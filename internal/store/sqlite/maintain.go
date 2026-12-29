package sqlite

import (
	"context"
	"time"

	"github.com/Nishan3411/traceflow/internal/sketch"
	"github.com/Nishan3411/traceflow/internal/store"
)

// maintenanceChunk keeps each maintenance transaction short, so that ingest
// waits milliseconds and not seconds for the single writer.
const maintenanceChunk = 4000

// Maintain merges old rollups into coarser ones and applies retention. Every
// data point lives at exactly one resolution at any time: a merge inserts the
// coarse row and deletes the fine ones in one transaction. Queries therefore
// read across resolutions without counting anything twice.
func (s *Store) Maintain(ctx context.Context, now int64) (store.MaintenanceReport, error) {
	var rep store.MaintenanceReport
	o := s.opt
	for _, step := range []struct{ from, to, age time.Duration }{{o.Bucket, o.Mid, o.FineFor}, {o.Mid, o.Coarse, o.MidFor}} {
		// Aligning the cutoff to the coarse width compacts whole buckets.
		cutoff := floor(now-int64(step.age), int64(step.to))
		for _, f := range []func(context.Context, int64, int64, int64) (int64, error){s.compactRollups, s.compactPoints} {
			for {
				n, err := f(ctx, int64(step.from), int64(step.to), cutoff)
				rep.RollupsCompacted += n
				if err != nil {
					return rep, err
				}
				if n < maintenanceChunk {
					break
				}
			}
		}
	}
	old := now - int64(o.CoarseFor)
	for _, table := range []string{"rollups", "points"} {
		n, err := s.del(ctx, "DELETE FROM "+table+" WHERE res = ? AND bucket < ?", int64(o.Coarse), old)
		rep.RollupsDeleted += n
		if err != nil {
			return rep, err
		}
	}
	for _, table := range []string{"errors", "nplusone"} {
		if _, err := s.del(ctx, "DELETE FROM "+table+" WHERE last_seen < ?", old); err != nil {
			return rep, err
		}
	}
	n, err := s.expireSpans(ctx, now-int64(o.SpansFor))
	rep.SpansDeleted += n
	if err != nil {
		return rep, err
	}
	if o.MaxBytes > 0 {
		for {
			st, err := s.Stats(ctx)
			if err != nil {
				return rep, err
			}
			if st.Bytes <= o.MaxBytes || st.Spans == 0 {
				break
			}
			// Drop the oldest twentieth and measure again.
			var minID int64
			if err := s.r.QueryRowContext(ctx, "SELECT min(id) FROM spans").Scan(&minID); err != nil {
				return rep, err
			}
			last := minID + max(st.Spans/20, 1000)
			var before int64
			if err := s.r.QueryRowContext(ctx, "SELECT max(start_ns) FROM spans WHERE id < ?", last).Scan(&before); err != nil {
				return rep, err
			}
			n, err := s.expireSpans(ctx, before+1)
			rep.SpansDeleted += n
			if err != nil {
				return rep, err
			}
			if n == 0 {
				break
			}
		}
	}
	for {
		n, err := s.del(ctx, "DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE ts < ? ORDER BY ts LIMIT ?)", now-int64(o.LogsFor), maintenanceChunk)
		rep.LogsDeleted += n
		if err != nil {
			return rep, err
		}
		if n < maintenanceChunk {
			break
		}
	}
	return rep, nil
}

func (s *Store) del(ctx context.Context, q string, args ...any) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.w.ExecContext(ctx, q, args...)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// expireSpans deletes from the oldest row ID forward and stops at the first
// chunk with nothing to delete, so it needs no index on time.
func (s *Store) expireSpans(ctx context.Context, cutoff int64) (int64, error) {
	var total int64
	for {
		n, err := s.del(ctx, "DELETE FROM spans WHERE id IN (SELECT id FROM spans ORDER BY id LIMIT ?) AND start_ns < ?", maintenanceChunk, cutoff)
		total += n
		if err != nil {
			return total, err
		}
		if n == 0 {
			break
		}
	}
	for {
		n, err := s.del(ctx, "DELETE FROM traces WHERE trace_id IN (SELECT trace_id FROM traces WHERE start_ns < ? ORDER BY start_ns LIMIT ?)", cutoff, maintenanceChunk)
		if err != nil {
			return total, err
		}
		if n < maintenanceChunk {
			return total, nil
		}
	}
}

func (s *Store) compactRollups(ctx context.Context, from, to, cutoff int64) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, err := s.begin(ctx)
	if err != nil {
		return 0, err
	}
	rows, err := t.tx.Query(`SELECT kind, bucket, k1, k2, k3, count, errors, sum_ns, min_ns, max_ns, sketch, exemplar
		FROM rollups WHERE res = ? AND bucket < ? ORDER BY bucket LIMIT ?`, from, cutoff, maintenanceChunk)
	if err != nil {
		t.err = err
		return 0, t.finish()
	}
	set := rollupSet{}
	var keys []rollupKey
	for rows.Next() {
		var k rollupKey
		var a agg
		var blob []byte
		if t.err = rows.Scan(&k.kind, &k.bucket, &k.k1, &k.k2, &k.k3, &a.count, &a.errors, &a.sum, &a.min, &a.max, &blob, &a.ex); t.err == nil {
			a.sk, t.err = sketch.Decode(blob)
		}
		if t.err != nil {
			break
		}
		keys = append(keys, k)
		k.bucket = floor(k.bucket, to)
		set.at(k).merge(&a)
	}
	rows.Close()
	for _, k := range keys {
		t.exec("DELETE FROM rollups WHERE kind=? AND bucket=? AND k1=? AND k2=? AND k3=? AND res=?", k.kind, k.bucket, k.k1, k.k2, k.k3, from)
	}
	t.saveRollups(set, to)
	return int64(len(keys)), t.finish()
}

func (s *Store) compactPoints(ctx context.Context, from, to, cutoff int64) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, err := s.begin(ctx)
	if err != nil {
		return 0, err
	}
	rows, err := t.tx.Query(`SELECT series, bucket, count, sum, min, max, last, last_ns, sketch
		FROM points WHERE res = ? AND bucket < ? ORDER BY bucket LIMIT ?`, from, cutoff, maintenanceChunk)
	if err != nil {
		t.err = err
		return 0, t.finish()
	}
	set := map[pointKey]*point{}
	var keys []pointKey
	for rows.Next() {
		var k pointKey
		var p point
		var blob []byte
		if t.err = rows.Scan(&k.series, &k.bucket, &p.count, &p.sum, &p.min, &p.max, &p.last, &p.lastNS, &blob); t.err == nil && blob != nil {
			p.sk, t.err = sketch.Decode(blob)
		}
		if t.err != nil {
			break
		}
		keys = append(keys, k)
		k.bucket = floor(k.bucket, to)
		if set[k] == nil {
			set[k] = &point{}
		}
		set[k].merge(&p)
	}
	rows.Close()
	for _, k := range keys {
		t.exec("DELETE FROM points WHERE series=? AND bucket=? AND res=?", k.series, k.bucket, from)
	}
	t.savePoints(set, to)
	return int64(len(keys)), t.finish()
}

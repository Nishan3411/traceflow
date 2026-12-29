package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/Nishan3411/traceflow/internal/errgroup"
	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/sketch"
	"github.com/Nishan3411/traceflow/internal/store"
)

// txn is one write transaction with its prepared statements. Cache entries
// that refer to rows created by the transaction are registered in undo, so a
// rollback leaves memory and disk in agreement.
type txn struct {
	s     *Store
	tx    *sql.Tx
	stmts map[string]*sql.Stmt
	undo  []func()
	err   error // first failure; later calls become no-ops
}

func (s *Store) begin(ctx context.Context) (*txn, error) {
	tx, err := s.w.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	return &txn{s: s, tx: tx, stmts: map[string]*sql.Stmt{}}, nil
}

func (t *txn) stmt(q string) *sql.Stmt {
	st := t.stmts[q]
	if st == nil && t.err == nil {
		if st, t.err = t.tx.Prepare(q); t.err != nil {
			t.err = fmt.Errorf("prepare %.60q: %w", q, t.err)
			return nil
		}
		t.stmts[q] = st
	}
	return st
}

// exec runs a statement and returns the number of rows it changed.
func (t *txn) exec(q string, args ...any) int64 {
	st := t.stmt(q)
	if t.err != nil {
		return 0
	}
	res, err := st.Exec(args...)
	if err != nil {
		t.err = err
		return 0
	}
	n, _ := res.RowsAffected()
	return n
}

// get scans one row and reports whether it exists.
func (t *txn) get(q string, args []any, dest ...any) bool {
	st := t.stmt(q)
	if t.err != nil {
		return false
	}
	err := st.QueryRow(args...).Scan(dest...)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		t.err = err
	}
	return err == nil
}

func (t *txn) finish() error {
	if t.err == nil {
		t.err = t.tx.Commit()
	}
	if t.err != nil {
		t.tx.Rollback()
		for _, f := range slices.Backward(t.undo) {
			f()
		}
	}
	return t.err
}

func (t *txn) nameID(n string) int64 {
	if id, ok := t.s.names[n]; ok {
		return id
	}
	var id int64
	if !t.get("INSERT INTO names(name) VALUES (?) RETURNING id", []any{n}, &id) {
		return 0
	}
	t.s.names[n] = id
	t.s.byID.Store(id, n)
	t.undo = append(t.undo, func() { delete(t.s.names, n); t.s.byID.Delete(id) })
	return id
}

type rollupKey struct {
	kind       store.RollupKind
	bucket     int64
	k1, k2, k3 int64
}

type agg struct {
	count, errors uint64
	sum           float64
	min, max      int64
	sk            *sketch.Sketch
	ex            []byte
}

func (a *agg) add(durNS int64, isErr bool, trace model.TraceID) {
	if a.count == 0 || durNS > a.max {
		a.max = durNS
		a.ex = slices.Clone(trace[:])
	}
	if a.count == 0 || durNS < a.min {
		a.min = durNS
	}
	a.count++
	if isErr {
		a.errors++
	}
	a.sum += float64(durNS)
	a.sk.Add(float64(durNS) / 1e6)
}

func (a *agg) merge(b *agg) {
	if b.count == 0 {
		return
	}
	if a.count == 0 || b.max > a.max {
		a.max, a.ex = b.max, b.ex
	}
	if a.count == 0 || b.min < a.min {
		a.min = b.min
	}
	a.count += b.count
	a.errors += b.errors
	a.sum += b.sum
	a.sk.Merge(b.sk)
}

type rollupSet map[rollupKey]*agg

func (r rollupSet) at(k rollupKey) *agg {
	a := r[k]
	if a == nil {
		a = &agg{sk: sketch.New()}
		r[k] = a
	}
	return a
}

func floor(ns, width int64) int64 { return ns - ((ns%width)+width)%width }

const selRollup = `SELECT count, errors, sum_ns, min_ns, max_ns, sketch, exemplar FROM rollups
	WHERE kind=? AND bucket=? AND k1=? AND k2=? AND k3=? AND res=?`

// saveRollups merges the increments into the stored rows.
func (t *txn) saveRollups(set rollupSet, res int64) {
	for k, a := range set {
		var old agg
		var blob []byte
		if t.get(selRollup, []any{k.kind, k.bucket, k.k1, k.k2, k.k3, res}, &old.count, &old.errors, &old.sum, &old.min, &old.max, &blob, &old.ex) {
			if old.sk, t.err = sketch.Decode(blob); t.err != nil {
				return
			}
			a.merge(&old)
		}
		t.exec(`INSERT OR REPLACE INTO rollups(kind,bucket,k1,k2,k3,res,count,errors,sum_ns,min_ns,max_ns,sketch,exemplar)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			k.kind, k.bucket, k.k1, k.k2, k.k3, res, a.count, a.errors, a.sum, a.min, a.max, a.sk.Encode(), a.ex)
		if t.err != nil {
			return
		}
	}
}

type traceDelta struct {
	start, end      int64
	rootSvc, rootOp int64
	rootDur         int64
	hasRoot         bool
	spans, errs     int
	services        []int64
}

func (s *Store) Write(ctx context.Context, b *store.Batch) (store.Written, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var w store.Written
	t, err := s.begin(ctx)
	if err != nil {
		return w, err
	}
	stored := t.spans(b.Spans, &w)
	t.logs(b.Logs, &w)
	t.metrics(b.Metrics, &w)
	if err := t.finish(); err != nil {
		return store.Written{}, err
	}
	// Call pairing works across batches in memory, and is applied after the
	// commit so that a failed and retried batch is never observed twice.
	s.observe(stored)
	return w, nil
}

func (t *txn) spans(in []*model.Span, w *store.Written) []*model.Span {
	s := t.s
	width := int64(s.opt.Bucket)
	set := rollupSet{}
	traces := map[model.TraceID]*traceDelta{}
	errs := map[string]*store.ErrorGroup{}
	stored := in[:0:0]
	for _, sp := range in {
		if sp.Resource != nil && !s.res[sp.Resource.ID] {
			j, _ := json.Marshal(sp.Resource.Attrs)
			t.exec("INSERT OR IGNORE INTO resources(id, attrs) VALUES (?,?)", sp.Resource.ID, string(j))
			id := sp.Resource.ID
			s.res[id] = true
			t.undo = append(t.undo, func() { delete(s.res, id) })
		}
		op := s.allowOp(sp.Service, sp.Op)
		data, err := encodeSpan(sp, op)
		if err != nil {
			w.Dropped++
			continue
		}
		svcID, opID := t.nameID(sp.Service), t.nameID(op)
		var parent any
		if !sp.ParentID.IsZero() {
			parent = sp.ParentID[:]
		}
		n := t.exec(`INSERT OR IGNORE INTO spans(trace_id, span_id, parent_id, service, op, kind, start_ns, dur_ns, error, data)
			VALUES (?,?,?,?,?,?,?,?,?,?)`,
			sp.TraceID[:], sp.SpanID[:], parent, svcID, opID, int(sp.Kind), sp.StartNS, sp.DurationNS, sp.Error, data)
		if t.err != nil {
			return nil
		}
		if n == 0 {
			w.Duplicates++
			continue
		}
		w.Spans++
		stored = append(stored, sp)

		d := traces[sp.TraceID]
		if d == nil {
			d = &traceDelta{start: sp.StartNS, end: sp.EndNS()}
			traces[sp.TraceID] = d
		}
		d.start, d.end = min(d.start, sp.StartNS), max(d.end, sp.EndNS())
		d.spans++
		if sp.Error {
			d.errs++
		}
		if !slices.Contains(d.services, svcID) {
			d.services = append(d.services, svcID)
		}
		if sp.ParentID.IsZero() {
			d.hasRoot, d.rootSvc, d.rootOp, d.rootDur = true, svcID, opID, sp.DurationNS
		}

		// Rates and percentiles are bucketed by the time a request ended: that
		// is when its latency became known, so the current bucket never
		// changes long after an alert has looked at it.
		bucket := floor(sp.EndNS(), width)
		if sp.IsEntry() {
			set.at(rollupKey{store.RollupEndpoint, bucket, svcID, opID, 0}).add(sp.DurationNS, sp.Error, sp.TraceID)
		}
		if sp.DBHash != "" {
			if !s.known[sp.DBHash] {
				t.exec("INSERT OR IGNORE INTO statements(hash, system, text, op) VALUES (?,?,?,?)", sp.DBHash, sp.DBSystem, sp.DBStatement, sp.Op)
				h := sp.DBHash
				s.known[h] = true
				t.undo = append(t.undo, func() { delete(s.known, h) })
			}
			set.at(rollupKey{store.RollupDB, bucket, svcID, t.nameID(sp.DBHash), 0}).add(sp.DurationNS, sp.Error, sp.TraceID)
		}
		for _, g := range spanErrors(sp) {
			collect(errs, g)
			set.at(rollupKey{store.RollupError, bucket, svcID, t.nameID(g.Fingerprint), 0}).add(0, true, sp.TraceID)
		}
	}
	for id, d := range traces {
		t.saveTrace(id, d)
	}
	t.saveRollups(set, width)
	for _, g := range errs {
		t.saveError(g, w)
	}
	return stored
}

func (t *txn) saveTrace(id model.TraceID, d *traceDelta) {
	var svcs string
	var rs, ro, rd sql.NullInt64
	var start, end int64
	var spans, errs int
	if t.get("SELECT start_ns, end_ns, root_service, root_op, root_dur, spans, errors, services FROM traces WHERE trace_id=?",
		[]any{id[:]}, &start, &end, &rs, &ro, &rd, &spans, &errs, &svcs) {
		d.start, d.end = min(d.start, start), max(d.end, end)
		d.spans += spans
		d.errs += errs
		if !d.hasRoot && rs.Valid {
			d.hasRoot, d.rootSvc, d.rootOp, d.rootDur = true, rs.Int64, ro.Int64, rd.Int64
		}
		for _, f := range strings.FieldsFunc(svcs, func(r rune) bool { return r == ',' }) {
			if v, _ := strconv.ParseInt(f, 10, 64); !slices.Contains(d.services, v) {
				d.services = append(d.services, v)
			}
		}
	}
	var b strings.Builder
	b.WriteByte(',')
	for _, v := range d.services {
		b.WriteString(strconv.FormatInt(v, 10))
		b.WriteByte(',')
	}
	null := func(v int64) any {
		if !d.hasRoot {
			return nil
		}
		return v
	}
	t.exec(`INSERT OR REPLACE INTO traces(trace_id, start_ns, end_ns, root_service, root_op, root_dur, spans, errors, services)
		VALUES (?,?,?,?,?,?,?,?,?)`, id[:], d.start, d.end, null(d.rootSvc), null(d.rootOp), null(d.rootDur), d.spans, d.errs, b.String())
}

// spanErrors lists the errors of a span: every recorded exception, or the
// failed status itself when no exception was attached. An error that merely
// passes through a caller is recorded there without an exception, so client
// spans and callers with a bare status are not counted a second time.
func spanErrors(sp *model.Span) []*store.ErrorGroup {
	str := func(m map[string]any, k string) string { v, _ := m[k].(string); return v }
	mk := func(ts int64, typ, msg, stack string) *store.ErrorGroup {
		return &store.ErrorGroup{
			Fingerprint: errgroup.Fingerprint(errgroup.Occurrence{Service: sp.Service, Op: sp.Op, Type: typ, Message: msg, Stack: stack}),
			Service:     sp.Service, Op: sp.Op, Type: typ, Message: msg, Stack: stack, Count: 1, FirstSeenNS: ts, LastSeenNS: ts,
			SampleTrace: sp.TraceID.String(), SampleSpan: sp.SpanID.String(),
		}
	}
	var out []*store.ErrorGroup
	for _, e := range sp.Events {
		if e.Name == "exception" {
			typ := str(e.Attrs, "exception.type")
			if typ == "" {
				typ = "exception"
			}
			ts := e.TimeNS
			if ts <= 0 {
				ts = sp.EndNS()
			}
			out = append(out, mk(ts, typ, str(e.Attrs, "exception.message"), str(e.Attrs, "exception.stacktrace")))
		}
	}
	if len(out) == 0 && sp.Error && sp.IsEntry() {
		typ, msg := str(sp.Attrs, "error.type"), sp.StatusMsg
		if code, ok := sp.Attrs["http.response.status_code"]; ok && typ == "" {
			typ = fmt.Sprintf("HTTP %v", code)
		}
		if typ == "" {
			typ = "error"
		}
		if msg == "" {
			msg = "request failed without a recorded exception"
		}
		out = append(out, mk(sp.EndNS(), typ, msg, ""))
	}
	return out
}

func collect(m map[string]*store.ErrorGroup, g *store.ErrorGroup) {
	old := m[g.Fingerprint]
	if old == nil {
		m[g.Fingerprint] = g
		return
	}
	g.Count += old.Count
	g.FirstSeenNS = min(g.FirstSeenNS, old.FirstSeenNS)
	if old.LastSeenNS > g.LastSeenNS {
		old.Count, old.FirstSeenNS = g.Count, g.FirstSeenNS
		return
	}
	m[g.Fingerprint] = g
}

func (t *txn) saveError(g *store.ErrorGroup, w *store.Written) {
	tid, _ := model.ParseTraceID(g.SampleTrace)
	args := []any{g.Fingerprint, t.nameID(g.Service), g.Op, g.Type, g.Message, g.Stack, g.Count, g.FirstSeenNS, g.LastSeenNS, tid[:], g.SampleSpan}
	if t.exec(`INSERT OR IGNORE INTO errors(fingerprint, service, op, type, message, stack, count, first_seen, last_seen, trace_id, span_id)
		VALUES (?,?,?,?,?,?,?,?,?,?,?)`, args...) == 1 {
		g.Status = "open"
		w.NewErrors = append(w.NewErrors, *g)
		return
	}
	// An error seen again after it was marked resolved is a regression.
	n := t.exec(`UPDATE errors SET status='open', regressed=1 WHERE fingerprint=? AND status='resolved' AND resolved_at < ?`, g.Fingerprint, g.LastSeenNS)
	t.exec(`UPDATE errors SET count = count + ?, first_seen = min(first_seen, ?),
		message = CASE WHEN ?4 >= last_seen THEN ?3 ELSE message END,
		trace_id = CASE WHEN ?4 >= last_seen THEN ?5 ELSE trace_id END,
		span_id = CASE WHEN ?4 >= last_seen THEN ?6 ELSE span_id END,
		last_seen = max(last_seen, ?4) WHERE fingerprint = ?7`,
		g.Count, g.FirstSeenNS, g.Message, g.LastSeenNS, tid[:], g.SampleSpan, g.Fingerprint)
	if n > 0 {
		g.Status, g.Regressed = "open", true
		w.NewErrors = append(w.NewErrors, *g)
	}
}

func (t *txn) logs(in []*model.Log, w *store.Written) {
	errs := map[string]*store.ErrorGroup{}
	set := rollupSet{}
	for _, l := range in {
		var attrs, tid, sid any
		if len(l.Attrs) > 0 {
			j, _ := json.Marshal(l.Attrs)
			attrs = string(j)
		}
		if !l.TraceID.IsZero() {
			tid = l.TraceID[:]
		}
		if !l.SpanID.IsZero() {
			sid = l.SpanID[:]
		}
		svc := t.nameID(l.Service)
		t.exec(`INSERT INTO logs(ts, service, host, severity, sev_text, body, attrs, trace_id, span_id) VALUES (?,?,?,?,?,?,?,?,?)`,
			l.TimeNS, svc, l.Host, l.Severity, l.SevText, l.Body, attrs, tid, sid)
		w.Logs++
		// An exception logged with a stack is tracked like one on a span.
		if typ, ok := l.Attrs["exception.type"].(string); ok && l.Severity >= 17 {
			stack, _ := l.Attrs["exception.stacktrace"].(string)
			msg, _ := l.Attrs["exception.message"].(string)
			if msg == "" {
				msg = l.Body
			}
			g := &store.ErrorGroup{Service: l.Service, Op: "log", Type: typ, Message: msg, Stack: stack, Count: 1,
				FirstSeenNS: l.TimeNS, LastSeenNS: l.TimeNS, SampleTrace: l.TraceID.String(), SampleSpan: l.SpanID.String()}
			g.Fingerprint = errgroup.Fingerprint(errgroup.Occurrence{Service: l.Service, Op: "log", Type: typ, Message: msg, Stack: stack})
			collect(errs, g)
			set.at(rollupKey{store.RollupError, floor(l.TimeNS, int64(t.s.opt.Bucket)), svc, t.nameID(g.Fingerprint), 0}).add(0, true, l.TraceID)
		}
	}
	t.saveRollups(set, int64(t.s.opt.Bucket))
	for _, g := range errs {
		t.saveError(g, w)
	}
}

// cumulative remembers the last sample of a counter, so that the next one can
// be stored as an increase.
type cumulative struct {
	start, ts int64
	value     float64
	count     uint64
	counts    []uint64
}

type pointKey struct{ series, bucket int64 }

type point struct {
	count          uint64
	sum            float64
	min, max, last float64
	lastNS         int64
	sk             *sketch.Sketch
}

func (p *point) merge(o *point) {
	if o.count == 0 {
		return
	}
	if p.count == 0 {
		p.min, p.max = o.min, o.max
	}
	p.min, p.max = math.Min(p.min, o.min), math.Max(p.max, o.max)
	if o.lastNS >= p.lastNS {
		p.last, p.lastNS = o.last, o.lastNS
	}
	p.count += o.count
	p.sum += o.sum
	if o.sk != nil {
		if p.sk == nil {
			p.sk = sketch.New()
		}
		p.sk.Merge(o.sk)
	}
}

func (t *txn) metrics(in []*model.MetricPoint, w *store.Written) {
	s := t.s
	set := map[pointKey]*point{}
	for _, m := range in {
		id, ok := t.seriesID(m)
		if t.err != nil {
			return
		}
		if !ok {
			w.Dropped++
			continue
		}
		p := toPoint(m, s.prevFor(t, id, m))
		if p == nil {
			w.Metrics++ // the baseline sample of a counter carries no increase
			continue
		}
		k := pointKey{id, floor(m.TimeNS, int64(s.opt.Bucket))}
		if old := set[k]; old != nil {
			old.merge(p)
		} else {
			set[k] = p
		}
		w.Metrics++
	}
	t.savePoints(set, int64(s.opt.Bucket))
}

// prevFor returns the previous cumulative sample and records the new one.
func (s *Store) prevFor(t *txn, id int64, m *model.MetricPoint) *cumulative {
	if !m.Cumulative || m.Type == model.MetricGauge {
		return nil
	}
	old, had := s.prev[id]
	if had && m.TimeNS <= old.ts {
		return &cumulative{ts: math.MaxInt64} // out of order: ignored by toPoint
	}
	s.prev[id] = cumulative{m.StartNS, m.TimeNS, m.Value, m.Count, m.Counts}
	t.undo = append(t.undo, func() {
		if had {
			s.prev[id] = old
		} else {
			delete(s.prev, id)
		}
	})
	if !had {
		return &cumulative{start: -1}
	}
	return &old
}

// toPoint converts a sample to an aggregatable point, or nil if it adds
// nothing. Cumulative samples become the increase since the previous one. A
// changed start time or a value that went down means the process restarted, in
// which case the whole new value is the increase.
func toPoint(m *model.MetricPoint, prev *cumulative) *point {
	p := &point{count: 1, lastNS: m.TimeNS}
	if m.Type == model.MetricHistogram {
		count, sum, counts := m.Count, m.Sum, slices.Clone(m.Counts)
		if m.Cumulative {
			switch {
			case prev.ts == math.MaxInt64 || prev.start == -1:
				return nil
			case prev.start == m.StartNS && prev.count <= m.Count && len(prev.counts) == len(counts):
				count -= prev.count
				sum -= prev.value
				for i := range counts {
					if counts[i] < prev.counts[i] {
						return nil
					}
					counts[i] -= prev.counts[i]
				}
			}
		}
		if count == 0 {
			return nil
		}
		p.count, p.sum, p.sk = count, sum, sketch.New()
		p.min, p.max = math.Inf(1), math.Inf(-1)
		for i, c := range counts {
			if c > 0 && i < len(m.Values) {
				p.sk.AddN(m.Values[i], c)
				p.min, p.max = math.Min(p.min, m.Values[i]), math.Max(p.max, m.Values[i])
			}
		}
		if math.IsInf(p.min, 0) {
			p.min, p.max = 0, 0
		}
		p.last = sum / float64(count)
		return p
	}
	v := m.Value
	if m.Type == model.MetricSum && m.Cumulative && m.Monotonic {
		switch {
		case prev.ts == math.MaxInt64 || prev.start == -1:
			return nil
		case prev.start == m.StartNS && prev.value <= v:
			v -= prev.value
		}
	}
	p.sum, p.min, p.max, p.last = v, v, v, v
	return p
}

func (t *txn) seriesID(m *model.MetricPoint) (int64, bool) {
	s := t.s
	attrs := "{}"
	if len(m.Attrs) > 0 {
		j, _ := json.Marshal(m.Attrs)
		attrs = string(j)
	}
	key := m.Name + "\x00" + m.Service + "\x00" + m.Host + "\x00" + attrs
	if id, ok := s.ser[key]; ok {
		return id, true
	}
	var id int64
	args := []any{m.Name, m.Service, m.Host, attrs}
	if !t.get("SELECT id FROM series WHERE name=? AND service=? AND host=? AND attrs=?", args, &id) {
		if len(s.ser) >= s.opt.MaxSeries {
			return 0, false
		}
		typ := m.Type.String()
		if m.Type == model.MetricSum && !m.Monotonic {
			typ = "gauge" // an up-down counter reads like a level
		}
		if !t.get("INSERT INTO series(name, service, host, attrs, type, unit) VALUES (?,?,?,?,?,?) RETURNING id", append(args, typ, m.Unit), &id) {
			return 0, false
		}
	}
	s.ser[key] = id
	t.undo = append(t.undo, func() { delete(s.ser, key) })
	return id, true
}

func (t *txn) savePoints(set map[pointKey]*point, res int64) {
	for k, p := range set {
		var old point
		var blob []byte
		if t.get("SELECT count, sum, min, max, last, last_ns, sketch FROM points WHERE series=? AND bucket=? AND res=?",
			[]any{k.series, k.bucket, res}, &old.count, &old.sum, &old.min, &old.max, &old.last, &old.lastNS, &blob) {
			if blob != nil {
				if old.sk, t.err = sketch.Decode(blob); t.err != nil {
					return
				}
			}
			p.merge(&old)
		}
		var sk []byte
		if p.sk != nil {
			sk = p.sk.Encode()
		}
		t.exec("INSERT OR REPLACE INTO points(series, bucket, res, count, sum, min, max, last, last_ns, sketch) VALUES (?,?,?,?,?,?,?,?,?,?)",
			k.series, k.bucket, res, p.count, p.sum, p.min, p.max, p.last, p.lastNS, sk)
		if t.err != nil {
			return
		}
	}
}

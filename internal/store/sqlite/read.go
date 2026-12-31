package sqlite

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/sketch"
	"github.com/Nishan3411/traceflow/internal/store"
)

const maxTraceSpans = 20_000

func (s *Store) Trace(ctx context.Context, id model.TraceID) ([]*model.Span, error) {
	rows, err := s.r.QueryContext(ctx, `SELECT span_id, parent_id, service, op, kind, start_ns, dur_ns, error, data
		FROM spans WHERE trace_id = ? LIMIT ?`, id[:], maxTraceSpans)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*model.Span
	resources := map[string]*model.Resource{}
	texts := map[string]string{}
	for rows.Next() {
		sp := &model.Span{TraceID: id}
		var sid, pid, data sql.RawBytes
		var svc, op int64
		if err := rows.Scan(&sid, &pid, &svc, &op, &sp.Kind, &sp.StartNS, &sp.DurationNS, &sp.Error, &data); err != nil {
			return nil, err
		}
		copy(sp.SpanID[:], sid)
		copy(sp.ParentID[:], pid)
		var d spanData
		if err := json.Unmarshal(data, &d); err != nil {
			return nil, err
		}
		sp.Service, sp.Op, sp.Name = s.name(svc), s.name(op), d.Name
		if sp.Name == "" {
			sp.Name = sp.Op
		}
		sp.StatusMsg, sp.Host, sp.DBSystem, sp.DBHash, sp.Peer = d.Msg, d.Host, d.System, d.Hash, d.Peer
		sp.Attrs, sp.Events = d.Attrs, d.Events
		for _, l := range d.Links {
			if tid, err := model.ParseTraceID(l.T); err == nil {
				sp.Links = append(sp.Links, model.Link{TraceID: tid, SpanID: parseSpanID(l.S)})
			}
		}
		if d.Resource != "" {
			if resources[d.Resource] == nil {
				resources[d.Resource] = &model.Resource{ID: d.Resource}
			}
			sp.Resource = resources[d.Resource]
		}
		if d.Hash != "" {
			texts[d.Hash] = ""
		}
		out = append(out, sp)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close()
	if len(out) == 0 {
		return nil, store.ErrNotFound
	}
	for rid, r := range resources {
		var j string
		if s.r.QueryRowContext(ctx, "SELECT attrs FROM resources WHERE id = ?", rid).Scan(&j) == nil {
			_ = json.Unmarshal([]byte(j), &r.Attrs)
		}
	}
	if len(texts) > 0 {
		hashes := make([]string, 0, len(texts))
		for h := range texts {
			hashes = append(hashes, h)
		}
		st, err := s.Statements(ctx, hashes)
		if err != nil {
			return nil, err
		}
		for _, sp := range out {
			sp.DBStatement = st[sp.DBHash].Text
		}
	}
	return out, nil
}

func parseSpanID(h string) (id model.SpanID) {
	if v, err := strconv.ParseUint(h, 16, 64); err == nil && len(h) == 16 {
		for i := range id {
			id[i] = byte(v >> (56 - 8*i))
		}
	}
	return
}

func clampLimit(n, def, most int) int {
	if n <= 0 {
		return def
	}
	return min(n, most)
}

func (s *Store) SearchTraces(ctx context.Context, q store.TraceQuery) ([]store.TraceSummary, error) {
	limit := clampLimit(q.Limit, 50, 500)
	const dur = "COALESCE(t.root_dur, t.end_ns - t.start_ns)"
	var from strings.Builder
	var args []any
	from.WriteString(`SELECT t.trace_id, t.start_ns, ` + dur + `, t.root_service, t.root_op, t.spans, t.errors, t.services FROM `)
	order := "t.start_ns"
	if q.Op != "" {
		// Start from the entry-span index, which is already in time order.
		svc, ok1 := s.lookup(ctx, q.Service)
		op, ok2 := s.lookup(ctx, q.Op)
		if !ok1 || !ok2 {
			return nil, nil
		}
		from.WriteString(`spans e INDEXED BY spans_entry CROSS JOIN traces t ON t.trace_id = e.trace_id
			WHERE e.kind IN (2, 5) AND e.service = ? AND e.op = ? AND e.start_ns >= ? AND e.start_ns < ?`)
		args = append(args, svc, op, q.From, q.To)
		order = "e.start_ns"
	} else {
		from.WriteString("traces t WHERE t.start_ns >= ? AND t.start_ns < ?")
		args = append(args, q.From, q.To)
		if q.Service != "" {
			svc, ok := s.lookup(ctx, q.Service)
			if !ok {
				return nil, nil
			}
			from.WriteString(" AND t.services LIKE ?")
			args = append(args, "%,"+strconv.FormatInt(svc, 10)+",%")
		}
	}
	if q.BeforeNS > 0 {
		from.WriteString(" AND t.start_ns < ?")
		args = append(args, q.BeforeNS)
	}
	if q.MinDurationNS > 0 {
		from.WriteString(" AND " + dur + " >= ?")
		args = append(args, q.MinDurationNS)
	}
	if q.MaxDurationNS > 0 {
		from.WriteString(" AND " + dur + " <= ?")
		args = append(args, q.MaxDurationNS)
	}
	if q.ErrorsOnly {
		from.WriteString(" AND t.errors > 0")
	}
	if q.Spread {
		// Every k-th microsecond of start time, which is as good as random.
		// Counting first keeps the sample a little below the limit.
		cond := from.String()
		var n int
		if err := s.r.QueryRowContext(ctx, "SELECT count(*) FROM "+cond[strings.Index(cond, " FROM ")+6:], args...).Scan(&n); err != nil {
			return nil, err
		}
		if k := (n*5/4 + limit - 1) / limit; k > 1 {
			from.WriteString(" AND (t.start_ns / 1000) % ? = 0")
			args = append(args, k)
		}
	}
	if q.SortSlowest {
		order = dur
	}
	from.WriteString(" ORDER BY " + order + " DESC LIMIT ?")
	args = append(args, limit*2) // a trace can enter one endpoint more than once
	rows, err := s.r.QueryContext(ctx, from.String(), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seen := map[model.TraceID]bool{}
	var out []store.TraceSummary
	for rows.Next() && len(out) < limit {
		var t store.TraceSummary
		var id sql.RawBytes
		var rs, ro sql.NullInt64
		var svcs string
		if err := rows.Scan(&id, &t.StartNS, &t.DurationNS, &rs, &ro, &t.Spans, &t.Errors, &svcs); err != nil {
			return nil, err
		}
		copy(t.TraceID[:], id)
		if seen[t.TraceID] {
			continue
		}
		seen[t.TraceID] = true
		if t.Complete = rs.Valid; t.Complete {
			t.RootService, t.RootOp = s.name(rs.Int64), s.name(ro.Int64)
		}
		for _, f := range strings.FieldsFunc(svcs, func(r rune) bool { return r == ',' }) {
			n, _ := strconv.ParseInt(f, 10, 64)
			t.Services = append(t.Services, s.name(n))
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// Entries returns requests into an endpoint. When there are more than limit it
// takes an even stride through the window, so a sample covers all of it.
func (s *Store) Entries(ctx context.Context, service, op string, from, to int64, limit int) ([]store.EntryRef, error) {
	svc, ok1 := s.lookup(ctx, service)
	opID, ok2 := s.lookup(ctx, op)
	if !ok1 || !ok2 {
		return nil, nil
	}
	const where = ` FROM spans INDEXED BY spans_entry WHERE kind IN (2, 5) AND service=? AND op=? AND start_ns >= ? AND start_ns < ?`
	var n int
	if err := s.r.QueryRowContext(ctx, "SELECT count(*)"+where, svc, opID, from, to).Scan(&n); err != nil {
		return nil, err
	}
	stride := max(1, (n+limit-1)/max(limit, 1))
	rows, err := s.r.QueryContext(ctx, `SELECT trace_id, span_id, start_ns, dur_ns, error FROM spans WHERE id IN (
		SELECT id FROM (SELECT id, row_number() OVER (ORDER BY start_ns) AS rn`+where+`) WHERE (rn - 1) % ? = 0) ORDER BY start_ns`, svc, opID, from, to, stride)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.EntryRef
	for rows.Next() {
		var e store.EntryRef
		var tid, sid sql.RawBytes
		if err := rows.Scan(&tid, &sid, &e.StartNS, &e.DurationNS, &e.Error); err != nil {
			return nil, err
		}
		copy(e.TraceID[:], tid)
		copy(e.SpanID[:], sid)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) Rollups(ctx context.Context, q store.RollupQuery) ([]store.Rollup, error) {
	query := `SELECT bucket, k1, k2, k3, count, errors, sum_ns, min_ns, max_ns, sketch, exemplar FROM rollups WHERE kind=? AND bucket >= ? AND bucket < ?`
	args := []any{q.Kind, floor(q.From, int64(s.opt.Bucket)), q.To}
	for i, k := range []string{q.K1, q.K2, q.K3} {
		if k == "" {
			continue
		}
		id, ok := s.lookup(ctx, k)
		if !ok {
			return nil, nil
		}
		query += " AND k" + strconv.Itoa(i+1) + "=?"
		args = append(args, id)
	}
	rows, err := s.r.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	set := rollupSet{}
	for rows.Next() {
		var k rollupKey
		var a agg
		var blob, ex sql.RawBytes
		if err := rows.Scan(&k.bucket, &k.k1, &k.k2, &k.k3, &a.count, &a.errors, &a.sum, &a.min, &a.max, &blob, &ex); err != nil {
			return nil, err
		}
		if a.sk, err = sketch.Decode(blob); err != nil {
			return nil, err
		}
		if q.Step > 0 {
			k.bucket = floor(k.bucket, q.Step)
		} else {
			k.bucket = q.From
		}
		if q.MergeK2 {
			k.k2 = 0
		}
		a.ex = slices.Clone(ex)
		set.at(k).merge(&a)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]store.Rollup, 0, len(set))
	for k, a := range set {
		r := store.Rollup{Bucket: k.bucket, K1: s.name(k.k1), Count: a.count, Errors: a.errors,
			SumNS: a.sum, MinNS: a.min, MaxNS: a.max, Sketch: a.sk}
		if k.k2 != 0 {
			r.K2 = s.name(k.k2)
		}
		if k.k3 != 0 {
			r.K3 = s.name(k.k3)
		}
		copy(r.Exemplar[:], a.ex)
		out = append(out, r)
	}
	slices.SortFunc(out, func(a, b store.Rollup) int {
		return cmp.Or(cmp.Compare(a.Bucket, b.Bucket), cmp.Compare(a.K1, b.K1), cmp.Compare(a.K2, b.K2), cmp.Compare(a.K3, b.K3))
	})
	return out, nil
}

// logFilter is the WHERE clause for a log query. ok is false when nothing can match.
func (s *Store) logFilter(ctx context.Context, q store.LogQuery) (where string, args []any, ok bool) {
	where, args = " WHERE ts >= ? AND ts < ?", []any{q.From, q.To}
	if !q.TraceID.IsZero() {
		where, args = " WHERE trace_id = ?", []any{q.TraceID[:]}
	}
	if q.Service != "" {
		id, ok := s.lookup(ctx, q.Service)
		if !ok {
			return "", nil, false
		}
		where += " AND service = ?"
		args = append(args, id)
	}
	if q.MinSeverity > 0 {
		where += " AND severity >= ?"
		args = append(args, q.MinSeverity)
	}
	if q.Contains != "" {
		where += ` AND body LIKE ? ESCAPE '\'`
		args = append(args, "%"+strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`).Replace(q.Contains)+"%")
	}
	if q.BeforeNS > 0 {
		where += " AND ts < ?"
		args = append(args, q.BeforeNS)
	}
	return where, args, true
}

func (s *Store) LogVolume(ctx context.Context, q store.LogQuery, step int64) ([]store.LogBucket, error) {
	where, args, ok := s.logFilter(ctx, q)
	if !ok {
		return nil, nil
	}
	step = max(step, 1)
	rows, err := s.r.QueryContext(ctx, `SELECT ts - ts % ? AS bucket, count(*), COALESCE(sum(severity >= 13 AND severity < 17), 0), COALESCE(sum(severity >= 17), 0)
		FROM logs`+where+` GROUP BY bucket ORDER BY bucket`, append([]any{step}, args...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.LogBucket
	for rows.Next() {
		var b store.LogBucket
		if err := rows.Scan(&b.Bucket, &b.Count, &b.Warn, &b.Error); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func (s *Store) Logs(ctx context.Context, q store.LogQuery) ([]model.Log, error) {
	where, args, ok := s.logFilter(ctx, q)
	if !ok {
		return nil, nil
	}
	query := "SELECT ts, service, host, severity, sev_text, body, attrs, trace_id, span_id FROM logs" + where + " ORDER BY ts DESC LIMIT ?"
	args = append(args, clampLimit(q.Limit, 100, 1000))
	rows, err := s.r.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.Log
	for rows.Next() {
		var l model.Log
		var svc int64
		var attrs, tid, sid sql.RawBytes
		if err := rows.Scan(&l.TimeNS, &svc, &l.Host, &l.Severity, &l.SevText, &l.Body, &attrs, &tid, &sid); err != nil {
			return nil, err
		}
		l.Service = s.name(svc)
		copy(l.TraceID[:], tid)
		copy(l.SpanID[:], sid)
		if len(attrs) > 0 {
			_ = json.Unmarshal(attrs, &l.Attrs)
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

const errorCols = `SELECT fingerprint, service, op, type, message, stack, count, first_seen, last_seen, trace_id, COALESCE(span_id,''), status, regressed FROM errors`

func (s *Store) scanError(sc interface{ Scan(...any) error }) (store.ErrorGroup, error) {
	var g store.ErrorGroup
	var svc int64
	var tid []byte
	err := sc.Scan(&g.Fingerprint, &svc, &g.Op, &g.Type, &g.Message, &g.Stack, &g.Count, &g.FirstSeenNS, &g.LastSeenNS, &tid, &g.SampleSpan, &g.Status, &g.Regressed)
	g.Service = s.name(svc)
	if len(tid) == 16 && !model.TraceID(tid).IsZero() {
		g.SampleTrace = model.TraceID(tid).String()
	}
	return g, err
}

func (s *Store) Errors(ctx context.Context, service, status string, from int64, limit int) ([]store.ErrorGroup, error) {
	q, args := errorCols+" WHERE last_seen >= ?", []any{from}
	if service != "" {
		id, ok := s.lookup(ctx, service)
		if !ok {
			return nil, nil
		}
		q, args = q+" AND service = ?", append(args, id)
	}
	if status != "" {
		q, args = q+" AND status = ?", append(args, status)
	}
	rows, err := s.r.QueryContext(ctx, q+" ORDER BY last_seen DESC LIMIT ?", append(args, clampLimit(limit, 100, 1000))...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.ErrorGroup
	for rows.Next() {
		g, err := s.scanError(rows)
		if err != nil {
			return nil, err
		}
		g.Stack = ""
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *Store) Error(ctx context.Context, fp string) (store.ErrorGroup, error) {
	g, err := s.scanError(s.r.QueryRowContext(ctx, errorCols+" WHERE fingerprint = ?", fp))
	if errors.Is(err, sql.ErrNoRows) {
		err = store.ErrNotFound
	}
	return g, err
}

func (s *Store) SetErrorStatus(ctx context.Context, fp, status string, nowNS int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.w.ExecContext(ctx, "UPDATE errors SET status=?, resolved_at=?, regressed=0 WHERE fingerprint=?", status, nowNS, fp)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return store.ErrNotFound
	}
	return nil
}

func (s *Store) Statements(ctx context.Context, hashes []string) (map[string]store.Statement, error) {
	out := map[string]store.Statement{}
	for chunk := range slices.Chunk(hashes, 500) {
		args := make([]any, len(chunk))
		for i, h := range chunk {
			args[i] = h
		}
		rows, err := s.r.QueryContext(ctx, "SELECT hash, system, text, op FROM statements WHERE hash IN (?"+strings.Repeat(",?", len(chunk)-1)+")", args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var st store.Statement
			if err := rows.Scan(&st.Hash, &st.System, &st.Text, &st.Op); err != nil {
				rows.Close()
				return nil, err
			}
			out[st.Hash] = st
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
		rows.Close()
	}
	return out, nil
}

func (s *Store) NPlusOnes(ctx context.Context, service string, from int64) ([]store.NPlusOne, error) {
	rows, err := s.r.QueryContext(ctx, `SELECT n.service, n.op, n.hash, COALESCE(st.text,''), n.traces, n.repeats, n.max_repeats, n.total_ns, n.first_seen, n.last_seen, n.sample
		FROM nplusone n LEFT JOIN statements st USING (hash) WHERE n.last_seen >= ? ORDER BY n.total_ns DESC LIMIT 200`, from)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.NPlusOne
	for rows.Next() {
		var n store.NPlusOne
		var svc, op, repeats, total int64
		var tid []byte
		if err := rows.Scan(&svc, &op, &n.Hash, &n.Statement, &n.Traces, &repeats, &n.MaxRepeats, &total, &n.FirstSeenNS, &n.LastSeenNS, &tid); err != nil {
			return nil, err
		}
		n.Service, n.Op = s.name(svc), s.name(op)
		if service != "" && n.Service != service {
			continue
		}
		n.AvgRepeats = float64(repeats) / float64(n.Traces)
		n.AvgTotalMS = float64(total) / float64(n.Traces) / 1e6
		n.SampleTrace = model.TraceID(tid).String()
		out = append(out, n)
	}
	return out, rows.Err()
}

func (s *Store) Metrics(ctx context.Context, service string) ([]store.MetricInfo, error) {
	rows, err := s.r.QueryContext(ctx, `SELECT name, max(unit), max(type), count(*), group_concat(DISTINCT service) FROM series
		WHERE (? = '' OR service = ?) GROUP BY name ORDER BY name`, service, service)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.MetricInfo
	for rows.Next() {
		var m store.MetricInfo
		var svcs string
		if err := rows.Scan(&m.Name, &m.Unit, &m.Type, &m.Series, &svcs); err != nil {
			return nil, err
		}
		m.Services = strings.Split(svcs, ",")
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) MetricSeries(ctx context.Context, q store.MetricQuery) ([]store.MetricSeries, error) {
	rows, err := s.r.QueryContext(ctx, `SELECT s.id, s.service, s.host, s.type, s.unit, s.attrs, p.bucket, p.res, p.count, p.sum, p.min, p.max, p.last, p.last_ns, p.sketch
		FROM series s CROSS JOIN points p ON p.series = s.id
		WHERE s.name = ? AND (?2 = '' OR ?2 = s.service) AND (?3 = '' OR ?3 = s.host) AND p.bucket >= ? AND p.bucket < ?
		ORDER BY s.id, p.bucket`, q.Name, q.Service, q.Host, floor(q.From, int64(s.opt.Bucket)), q.To)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.MetricSeries
	var cur *point
	var curID, curBucket int64 = -1, 0
	flush := func() {
		if cur == nil {
			return
		}
		v := store.MetricValue{Bucket: curBucket, Count: cur.count, Min: cur.min, Max: cur.max, Last: cur.last, Sum: cur.sum, Avg: cur.sum / math.Max(float64(cur.count), 1)}
		if cur.sk != nil {
			v.P50, v.P95, v.P99 = cur.sk.Quantile(.5), cur.sk.Quantile(.95), cur.sk.Quantile(.99)
		}
		ms := &out[len(out)-1]
		ms.Points = append(ms.Points, v)
		cur = nil
	}
	for rows.Next() {
		var ms store.MetricSeries
		var id, bucket, res int64
		var attrs string
		var p point
		var blob sql.RawBytes
		if err := rows.Scan(&id, &ms.Service, &ms.Host, &ms.Type, &ms.Unit, &attrs, &bucket, &res, &p.count, &p.sum, &p.min, &p.max, &p.last, &p.lastNS, &blob); err != nil {
			return nil, err
		}
		if len(blob) > 0 {
			if p.sk, err = sketch.Decode(blob); err != nil {
				return nil, err
			}
		}
		if q.Step > 0 {
			bucket = floor(bucket, q.Step)
		} else {
			bucket = q.From
		}
		if id != curID || bucket != curBucket {
			flush()
		}
		if id != curID {
			if len(out) >= 200 {
				break
			}
			_ = json.Unmarshal([]byte(attrs), &ms.Attrs)
			out = append(out, ms)
		}
		curID, curBucket = id, bucket
		if cur == nil {
			cur = &point{}
		}
		cur.merge(&p)
	}
	flush()
	return out, rows.Err()
}

func (s *Store) Stats(ctx context.Context) (store.Stats, error) {
	var st store.Stats
	var pages, free, size int64
	// Row counts are estimated from row IDs, which is exact until retention
	// has removed rows from the middle, and costs nothing at any size.
	err := s.r.QueryRowContext(ctx, `SELECT
		(SELECT COALESCE(max(id) - min(id) + 1, 0) FROM spans), (SELECT count(*) FROM traces),
		(SELECT COALESCE(max(id) - min(id) + 1, 0) FROM logs), (SELECT count(*) FROM series), (SELECT count(*) FROM rollups),
		(SELECT page_count FROM pragma_page_count), (SELECT freelist_count FROM pragma_freelist_count), (SELECT page_size FROM pragma_page_size)`).
		Scan(&st.Spans, &st.Traces, &st.Logs, &st.Series, &st.Rollups, &pages, &free, &size)
	st.Bytes = (pages - free) * size
	st.EdgesUnpaired = s.unpaired.Load()
	return st, err
}

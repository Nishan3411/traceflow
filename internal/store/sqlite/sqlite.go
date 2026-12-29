// Package sqlite is the embedded telemetry store.
//
// The central decision is that raw spans and everything derived from them
// (trace summaries, latency rollups, error groups) commit in one transaction,
// and that aggregates only count spans which were really inserted. Exporters
// retry, and the unique index on (trace_id, span_id) turns their at-least-once
// delivery into exactly-once rollups, with nothing to rebuild after a crash.
package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"

	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/store"
)

type Options struct {
	Path string

	Bucket time.Duration // finest rollup, default 10s
	Mid    time.Duration // default 1m
	Coarse time.Duration // default 1h

	FineFor   time.Duration // age at which fine rollups are merged into Mid
	MidFor    time.Duration // age at which Mid rollups are merged into Coarse
	CoarseFor time.Duration // age at which Coarse rollups are deleted

	SpansFor time.Duration // retention of raw spans and traces
	LogsFor  time.Duration
	MaxBytes int64 // when set, the oldest spans go first once data exceeds this

	MaxOpsPerService int // further operations are counted as "(other)"
	MaxSeries        int

	EdgeTTL      time.Duration // how long a span waits for the other side of a call
	NPlusOneMin  int           // sequential repeats that count as N+1
	NPlusOneIdle time.Duration
}

func (o Options) withDefaults() Options {
	def := func(d *time.Duration, v time.Duration) {
		if *d <= 0 {
			*d = v
		}
	}
	def(&o.Bucket, 10*time.Second)
	def(&o.Mid, time.Minute)
	def(&o.Coarse, time.Hour)
	def(&o.FineFor, 3*time.Hour)
	def(&o.MidFor, 3*24*time.Hour)
	def(&o.CoarseFor, 90*24*time.Hour)
	def(&o.SpansFor, 7*24*time.Hour)
	def(&o.LogsFor, 7*24*time.Hour)
	def(&o.EdgeTTL, 30*time.Second)
	def(&o.NPlusOneIdle, 10*time.Second)
	if o.MaxOpsPerService <= 0 {
		o.MaxOpsPerService = 300
	}
	if o.MaxSeries <= 0 {
		o.MaxSeries = 20_000
	}
	if o.NPlusOneMin <= 0 {
		o.NPlusOneMin = 5
	}
	return o
}

type Store struct {
	opt Options
	w   *sql.DB // exactly one connection
	r   *sql.DB // read pool; WAL lets it run alongside the writer

	mu    sync.Mutex // guards the writer and every field below
	names map[string]int64
	ops   map[string]map[string]bool
	res   map[string]bool
	known map[string]bool // statement hashes
	ser   map[string]int64
	prev  map[int64]cumulative
	edges edgeState
	loops map[loopKey]*loop

	byID     sync.Map // int64 -> string, shared with readers
	unpaired atomic.Int64
}

var _ store.Store = (*Store)(nil)

func Open(opt Options) (*Store, error) {
	opt = opt.withDefaults()
	if err := os.MkdirAll(filepath.Dir(opt.Path), 0o700); err != nil {
		return nil, err
	}
	s := &Store{opt: opt, names: map[string]int64{}, ops: map[string]map[string]bool{},
		res: map[string]bool{}, known: map[string]bool{}, ser: map[string]int64{}, prev: map[int64]cumulative{},
		edges: newEdgeState(), loops: map[loopKey]*loop{}}
	var err error
	// synchronous=NORMAL in WAL mode: a power cut can lose the last commits but
	// cannot corrupt the database. A crash of the process loses nothing.
	if s.w, err = OpenDB(opt.Path, "synchronous(NORMAL)", "cache_size(-65536)", "wal_autocheckpoint(4000)"); err != nil {
		return nil, err
	}
	s.w.SetMaxOpenConns(1)
	if err = Migrate(s.w, migrations); err != nil {
		s.w.Close()
		return nil, err
	}
	if s.r, err = OpenDB(opt.Path, "query_only(1)", "cache_size(-16384)", "mmap_size(268435456)"); err != nil {
		s.w.Close()
		return nil, err
	}
	s.r.SetMaxOpenConns(6)
	if err = s.warm(); err != nil {
		s.Close()
		return nil, err
	}
	return s, nil
}

// OpenDB opens a SQLite file in WAL mode. It is shared with the control store.
func OpenDB(path string, pragmas ...string) (*sql.DB, error) {
	// Telemetry can hold sensitive text, so the file is readable by its owner only.
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	f.Close()
	q := url.Values{"_txlock": {"immediate"}}
	for _, p := range append([]string{"busy_timeout(10000)", "journal_mode(WAL)", "foreign_keys(1)"}, pragmas...) {
		q.Add("_pragma", p)
	}
	db, err := sql.Open("sqlite", "file:"+(&url.URL{Path: path}).EscapedPath()+"?"+q.Encode())
	if err != nil {
		return nil, err
	}
	if err = db.Ping(); err != nil {
		db.Close()
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	return db, nil
}

func Migrate(db *sql.DB, steps []string) error {
	var v int
	if err := db.QueryRow("PRAGMA user_version").Scan(&v); err != nil {
		return err
	}
	if v > len(steps) {
		return fmt.Errorf("database schema version %d is newer than this build supports (%d)", v, len(steps))
	}
	for ; v < len(steps); v++ {
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		if _, err = tx.Exec(steps[v]); err == nil {
			_, err = tx.Exec("PRAGMA user_version = " + strconv.Itoa(v+1))
		}
		if err != nil {
			tx.Rollback()
			return fmt.Errorf("migration %d: %w", v+1, err)
		}
		if err = tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) warm() error {
	rows, err := s.w.Query("SELECT id, name FROM names")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var n string
		if err := rows.Scan(&id, &n); err != nil {
			return err
		}
		s.names[n] = id
		s.byID.Store(id, n)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	rows.Close()
	// Rebuild the cardinality guard from the most recent rollups.
	rows, err = s.w.Query("SELECT DISTINCT k1, k2 FROM rollups WHERE kind = ?", store.RollupEndpoint)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var a, b int64
		if err := rows.Scan(&a, &b); err != nil {
			return err
		}
		s.allowOp(s.name(a), s.name(b))
	}
	return rows.Err()
}

func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.w.Exec("PRAGMA wal_checkpoint(TRUNCATE)")
	err := s.w.Close()
	if s.r != nil {
		s.r.Close()
	}
	return err
}

func (s *Store) BucketNS() int64 { return int64(s.opt.Bucket) }

func (s *Store) name(id int64) string {
	if v, ok := s.byID.Load(id); ok {
		return v.(string)
	}
	var n string // written after this reader looked
	if s.r != nil && s.r.QueryRow("SELECT name FROM names WHERE id = ?", id).Scan(&n) == nil {
		s.byID.Store(id, n)
	}
	return n
}

// lookup returns the ID of a name without creating it.
func (s *Store) lookup(ctx context.Context, n string) (int64, bool) {
	var id int64
	err := s.r.QueryRowContext(ctx, "SELECT id FROM names WHERE name = ?", n).Scan(&id)
	return id, err == nil
}

// allowOp applies the cardinality limit: a service that puts IDs in its span
// names must not be able to create unlimited rollup series.
func (s *Store) allowOp(service, op string) string {
	m := s.ops[service]
	if m == nil {
		m = map[string]bool{}
		s.ops[service] = m
	}
	if m[op] {
		return op
	}
	if len(m) >= s.opt.MaxOpsPerService {
		return "(other)"
	}
	m[op] = true
	return op
}

// spanData is the part of a span that is only read back whole.
type spanData struct {
	Name     string         `json:"n,omitempty"`
	Msg      string         `json:"m,omitempty"`
	Host     string         `json:"h,omitempty"`
	Resource string         `json:"r,omitempty"`
	System   string         `json:"s,omitempty"`
	Hash     string         `json:"q,omitempty"`
	Peer     string         `json:"p,omitempty"`
	Attrs    map[string]any `json:"a,omitempty"`
	Events   []model.Event  `json:"e,omitempty"`
	Links    []linkData     `json:"l,omitempty"`
}

type linkData struct {
	T, S string
}

func encodeSpan(sp *model.Span, op string) ([]byte, error) {
	d := spanData{Msg: sp.StatusMsg, Host: sp.Host, System: sp.DBSystem, Hash: sp.DBHash, Peer: sp.Peer, Attrs: sp.Attrs, Events: sp.Events}
	if sp.Name != op {
		d.Name = sp.Name
	}
	if sp.Resource != nil {
		d.Resource = sp.Resource.ID
	}
	for _, l := range sp.Links {
		d.Links = append(d.Links, linkData{l.TraceID.String(), l.SpanID.String()})
	}
	return json.Marshal(&d)
}

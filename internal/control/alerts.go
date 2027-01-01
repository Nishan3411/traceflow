package control

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/Nishan3411/traceflow/internal/rootcause"
)

type Rule struct {
	ID      int64  `json:"id"`
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`

	Kind string `json:"kind"` // threshold or anomaly
	// Metric is p50, p95, p99, mean, error_rate or request_rate for thresholds;
	// latency, error_rate or traffic for anomalies; or the name of any stored
	// OpenTelemetry metric, such as system.cpu.utilization.
	Metric  string `json:"metric"`
	Service string `json:"service"` // empty matches every service
	Op      string `json:"op"`      // empty matches every endpoint

	Compare    string  `json:"compare,omitempty"` // > or <
	Threshold  float64 `json:"threshold,omitempty"`
	WindowSec  int     `json:"window_s,omitempty"`
	MinCount   uint64  `json:"min_count,omitempty"`
	ForSec     int     `json:"for_s"`     // must hold this long before firing
	ResolveSec int     `json:"resolve_s"` // must be clear this long before resolving
	Severity   string  `json:"severity"`  // info, warning, critical
}

var spanMetrics = map[string]bool{"p50": true, "p95": true, "p99": true, "mean": true, "error_rate": true, "request_rate": true}

// OnSpans reports whether the metric is computed from request rollups.
func (r *Rule) OnSpans() bool { return r.Kind == "anomaly" || spanMetrics[r.Metric] }

func (r *Rule) Validate() error {
	bad := func(f string, a ...any) error { return fmt.Errorf("%w: "+f, append([]any{ErrInvalid}, a...)...) }
	r.Name = strings.TrimSpace(r.Name)
	switch {
	case r.Name == "" || len(r.Name) > 100:
		return bad("name needs 1 to 100 characters")
	case r.Kind != "threshold" && r.Kind != "anomaly":
		return bad("kind must be threshold or anomaly")
	case r.Kind == "anomaly" && r.Metric != "latency" && r.Metric != "error_rate" && r.Metric != "traffic":
		return bad("an anomaly rule watches latency, error_rate or traffic")
	case r.Metric == "" || len(r.Metric) > 200:
		return bad("metric is required")
	case r.Kind == "threshold" && r.Compare != ">" && r.Compare != "<":
		return bad("compare must be > or <")
	case r.Kind == "threshold" && (r.WindowSec < 1 || r.WindowSec > 86400):
		return bad("window must be 1 to 86400 seconds")
	case r.ForSec < 0 || r.ForSec > 86400 || r.ResolveSec < 0 || r.ResolveSec > 86400:
		return bad("durations must be 0 to 86400 seconds")
	case r.Severity != "info" && r.Severity != "warning" && r.Severity != "critical":
		return bad("severity must be info, warning or critical")
	case !r.OnSpans() && r.Op != "":
		return bad("an endpoint filter only applies to request metrics")
	}
	return nil
}

func (d *DB) Rules() ([]Rule, error) {
	rows, err := d.db.Query("SELECT id, name, body, enabled FROM rules ORDER BY id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Rule{}
	for rows.Next() {
		var r Rule
		var id int64
		var name, body string
		var on bool
		if err := rows.Scan(&id, &name, &body, &on); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(body), &r); err != nil {
			return nil, err
		}
		r.ID, r.Name, r.Enabled = id, name, on
		out = append(out, r)
	}
	return out, rows.Err()
}

// SaveRule inserts when the ID is zero and updates otherwise.
func (d *DB) SaveRule(r Rule) (Rule, error) {
	if err := r.Validate(); err != nil {
		return r, err
	}
	body, _ := json.Marshal(r)
	if r.ID != 0 {
		return r, d.one(d.db.Exec("UPDATE rules SET name=?, body=?, enabled=? WHERE id=?", r.Name, string(body), r.Enabled, r.ID))
	}
	err := d.db.QueryRow("INSERT INTO rules(name, body, enabled, created) VALUES (?,?,?,?) RETURNING id", r.Name, string(body), r.Enabled, time.Now().Unix()).Scan(&r.ID)
	return r, err
}

func (d *DB) DeleteRule(id int64) error {
	return d.one(d.db.Exec("DELETE FROM rules WHERE id = ?", id))
}

const (
	StatePending  = "pending"
	StateFiring   = "firing"
	StateResolved = "resolved"
)

type Alert struct {
	ID          int64  `json:"id"`
	RuleID      int64  `json:"rule_id"`
	Rule        string `json:"rule"`
	Kind        string `json:"kind"`
	Metric      string `json:"metric"`
	Severity    string `json:"severity"`
	Fingerprint string `json:"fingerprint"`
	State       string `json:"state"`
	Service     string `json:"service,omitempty"`
	Op          string `json:"op,omitempty"`
	Host        string `json:"host,omitempty"`

	Value    float64 `json:"value"`
	Expected float64 `json:"expected"` // the threshold, or the baseline
	Peak     float64 `json:"peak"`
	Summary  string  `json:"summary"`

	OnsetNS    int64 `json:"onset_ns"`   // when the data first looked wrong
	StartedNS  int64 `json:"started_ns"` // when the rule first matched
	FiredNS    int64 `json:"fired_ns,omitempty"`
	ClearNS    int64 `json:"clear_ns,omitempty"` // when the condition last went away
	ResolvedNS int64 `json:"resolved_ns,omitempty"`
	UpdatedNS  int64 `json:"updated_ns"`
	NotifiedNS int64 `json:"notified_ns,omitempty"`

	RootCause *rootcause.Result `json:"root_cause,omitempty"`
}

type Delivery struct {
	ID       int64  `json:"id"`
	AlertID  int64  `json:"alert_id"`
	Channel  string `json:"channel"`
	Event    string `json:"event"`
	Payload  []byte `json:"-"`
	Attempts int    `json:"attempts"`
	State    string `json:"state"` // queued, sent, failed
	Error    string `json:"error,omitempty"`
	Updated  int64  `json:"updated_ns"`
}

// SaveAlert stores the alert, and in the same transaction queues a notification
// for each channel. A crash therefore cannot leave a firing alert nobody was
// told about, nor a notification for an alert that was never recorded.
func (d *DB) SaveAlert(a *Alert, event string, channels []string) error {
	tx, err := d.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if a.ID == 0 {
		if err := tx.QueryRow("INSERT INTO alerts(rule, fingerprint, state, started, updated, body) VALUES (?,?,?,?,?,'{}') RETURNING id",
			a.RuleID, a.Fingerprint, a.State, a.StartedNS, a.UpdatedNS).Scan(&a.ID); err != nil {
			return err
		}
	}
	body, err := json.Marshal(a)
	if err != nil {
		return err
	}
	if _, err := tx.Exec("UPDATE alerts SET state=?, updated=?, body=? WHERE id=?", a.State, a.UpdatedNS, string(body), a.ID); err != nil {
		return err
	}
	if event != "" {
		for _, c := range channels {
			if _, err := tx.Exec("INSERT INTO outbox(alert, channel, event, payload, next_at, updated) VALUES (?,?,?,?,?,?)",
				a.ID, c, event, string(body), a.UpdatedNS, a.UpdatedNS); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

func (d *DB) DropAlert(id int64) error {
	_, err := d.db.Exec("DELETE FROM alerts WHERE id = ? AND state = 'pending'", id)
	return err
}

// Alerts lists by state, newest first. An empty state means everything that
// fired; pending alerts are shown only on request.
func (d *DB) Alerts(states []string, limit int) ([]*Alert, error) {
	if len(states) == 0 {
		states = []string{StateFiring, StateResolved}
	}
	args := make([]any, 0, len(states)+1)
	for _, s := range states {
		args = append(args, s)
	}
	rows, err := d.db.Query("SELECT body FROM alerts WHERE state IN (?"+strings.Repeat(",?", len(states)-1)+") ORDER BY state = 'firing' DESC, started DESC, id DESC LIMIT ?", append(args, limit)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Alert{}
	for rows.Next() {
		var body string
		if err := rows.Scan(&body); err != nil {
			return nil, err
		}
		a := &Alert{}
		if err := json.Unmarshal([]byte(body), a); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (d *DB) Alert(id int64) (*Alert, error) {
	var body string
	err := d.db.QueryRow("SELECT body FROM alerts WHERE id = ?", id).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	} else if err != nil {
		return nil, err
	}
	a := &Alert{}
	return a, json.Unmarshal([]byte(body), a)
}

// DueDeliveries returns what can be sent now. An item waits while an older one
// for the same alert and channel is still queued, so "resolved" can never
// overtake "firing".
func (d *DB) DueDeliveries(nowNS int64, limit int) ([]Delivery, error) {
	return d.deliveries(`SELECT id, alert, channel, event, payload, attempts, state, error, updated FROM outbox o
		WHERE state = 'queued' AND next_at <= ? AND NOT EXISTS (SELECT 1 FROM outbox p WHERE p.alert = o.alert AND p.channel = o.channel AND p.state = 'queued' AND p.id < o.id)
		ORDER BY id LIMIT ?`, nowNS, limit)
}

func (d *DB) AlertDeliveries(alert int64) ([]Delivery, error) {
	return d.deliveries("SELECT id, alert, channel, event, payload, attempts, state, error, updated FROM outbox WHERE alert = ? ORDER BY id LIMIT ?", alert, 100)
}

func (d *DB) deliveries(q string, args ...any) ([]Delivery, error) {
	rows, err := d.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Delivery{}
	for rows.Next() {
		var x Delivery
		if err := rows.Scan(&x.ID, &x.AlertID, &x.Channel, &x.Event, &x.Payload, &x.Attempts, &x.State, &x.Error, &x.Updated); err != nil {
			return nil, err
		}
		out = append(out, x)
	}
	return out, rows.Err()
}

func (d *DB) FinishDelivery(x Delivery, nextNS int64) error {
	_, err := d.db.Exec("UPDATE outbox SET state=?, attempts=?, error=?, next_at=?, updated=? WHERE id=?", x.State, x.Attempts, x.Error, nextNS, x.Updated, x.ID)
	return err
}

// Prune drops resolved alerts and finished deliveries older than the cutoff.
func (d *DB) Prune(beforeNS int64) error {
	_, err := d.db.Exec("DELETE FROM alerts WHERE state = 'resolved' AND updated < ?", beforeNS)
	if err == nil {
		_, err = d.db.Exec("DELETE FROM outbox WHERE state <> 'queued' AND updated < ?", beforeNS)
	}
	return err
}

// AlertTimes returns the times between from and to in which an alert was
// active, so that they are not taken for normal.
func (d *DB) AlertTimes(from, to int64) ([][2]int64, error) {
	as, err := d.Alerts(nil, 200)
	if err != nil {
		return nil, err
	}
	var out [][2]int64
	for _, a := range as {
		end := a.ResolvedNS
		if end == 0 {
			end = to
		}
		if a.OnsetNS < to && end > from {
			out = append(out, [2]int64{a.OnsetNS, end})
		}
	}
	return out, nil
}

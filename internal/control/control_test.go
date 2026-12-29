package control

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func open(t *testing.T) (*DB, string) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "c.db")
	d, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	return d, p
}

func TestLoginAndSessions(t *testing.T) {
	d, path := open(t)
	if err := d.SetUser("ada", "short", "admin"); !errors.Is(err, ErrInvalid) {
		t.Fatal("a short password was accepted")
	}
	if err := d.SetUser("ada", "correct horse", "admin"); err != nil {
		t.Fatal(err)
	}
	for _, c := range [][2]string{{"ada", "wrong horse"}, {"bob", "correct horse"}} {
		if _, _, err := d.Login(c[0], c[1]); err != ErrNotFound {
			t.Fatal(c, err)
		}
	}
	tok, u, err := d.Login("ada", "correct horse")
	if err != nil || u.Role != "admin" {
		t.Fatal(err)
	}
	if s, err := d.Session(tok); err != nil || s.Name != "ada" {
		t.Fatal(err)
	}
	if err := d.SetUser("ada", "a new password", "viewer"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Session(tok); err != ErrNotFound {
		t.Fatal("a password change must end sessions")
	}
	d.db.Exec("PRAGMA wal_checkpoint(TRUNCATE)")
	raw, _ := os.ReadFile(path)
	if strings.Contains(string(raw), "correct horse") || strings.Contains(string(raw), tok) {
		t.Fatal("a password or session token is stored in clear")
	}
}

func TestKeys(t *testing.T) {
	d, _ := open(t)
	secret := NewSecret()
	k, err := d.AddKey("ci", "ingest", secret)
	if err != nil || d.KeyScope(secret) != "ingest" || d.KeyScope("other") != "" || d.KeyScope("") != "" {
		t.Fatal(k, err)
	}
	if err := d.DeleteKey(k.ID); err != nil || d.KeyScope(secret) != "" {
		t.Fatal("a deleted key still works")
	}
	if _, err := d.AddKey("x", "root", secret); !errors.Is(err, ErrInvalid) {
		t.Fatal("unknown scope accepted")
	}
}

func TestOneLiveAlertPerFingerprint(t *testing.T) {
	d, _ := open(t)
	a := &Alert{Fingerprint: "f", State: StateFiring}
	if err := d.SaveAlert(a, "", nil); err != nil {
		t.Fatal(err)
	}
	if err := d.SaveAlert(&Alert{Fingerprint: "f", State: StatePending}, "", nil); err == nil {
		t.Fatal("the database must refuse a second live alert")
	}
	a.State = StateResolved
	if err := d.SaveAlert(a, "", nil); err != nil {
		t.Fatal(err)
	}
	if err := d.SaveAlert(&Alert{Fingerprint: "f", State: StateFiring}, "", nil); err != nil {
		t.Fatal(err)
	}
}

func TestRuleValidation(t *testing.T) {
	ok := Rule{Name: "r", Kind: "threshold", Metric: "p95", Compare: ">", WindowSec: 60, Severity: "info"}
	if err := ok.Validate(); err != nil {
		t.Fatal(err)
	}
	for name, mod := range map[string]func(*Rule){
		"no name": func(r *Rule) { r.Name = " " }, "kind": func(r *Rule) { r.Kind = "x" }, "compare": func(r *Rule) { r.Compare = "" },
		"window": func(r *Rule) { r.WindowSec = 0 }, "severity": func(r *Rule) { r.Severity = "p1" }, "negative": func(r *Rule) { r.ForSec = -1 },
		"anomaly metric": func(r *Rule) { r.Kind = "anomaly" }, "op on host metric": func(r *Rule) { r.Metric, r.Op = "system.cpu.utilization", "x" },
	} {
		r := ok
		mod(&r)
		if err := r.Validate(); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: accepted", name)
		}
	}
}

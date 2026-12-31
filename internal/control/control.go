// Package control stores what operators configure: users, sessions, keys, alert
// rules, alert state and the notification outbox. It lives in its own database
// file, so that it never waits for telemetry ingest, and so that the telemetry
// store can be replaced without touching it.
package control

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/argon2"

	"github.com/Nishan3411/traceflow/internal/store/sqlite"
)

var (
	ErrNotFound = errors.New("not found")
	ErrInvalid  = errors.New("invalid")
)

var migrations = []string{`
CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, hash TEXT NOT NULL, role TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE sessions (token TEXT PRIMARY KEY, user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE keys (id INTEGER PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE rules (id INTEGER PRIMARY KEY, name TEXT NOT NULL, body TEXT NOT NULL, enabled INTEGER NOT NULL, created INTEGER NOT NULL);
CREATE TABLE alerts (
  id INTEGER PRIMARY KEY, rule INTEGER NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
  started INTEGER NOT NULL, updated INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX alerts_state ON alerts(state, updated);
-- The database itself enforces deduplication: one live alert per fingerprint.
CREATE UNIQUE INDEX alerts_live ON alerts(fingerprint) WHERE state IN ('pending', 'firing');
CREATE TABLE outbox (
  id INTEGER PRIMARY KEY, alert INTEGER NOT NULL, channel TEXT NOT NULL, event TEXT NOT NULL, payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'queued', error TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL
);
CREATE INDEX outbox_state ON outbox(state, next_at);
`, `
CREATE TABLE dashboards (id INTEGER PRIMARY KEY, name TEXT NOT NULL, body TEXT NOT NULL, updated INTEGER NOT NULL);
`}

type DB struct {
	db *sql.DB

	mu   sync.RWMutex
	keys map[string]string // key hash -> scope
}

func Open(path string) (*DB, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	db, err := sqlite.OpenDB(path, "synchronous(FULL)")
	if err != nil {
		return nil, err
	}
	if err := sqlite.Migrate(db, migrations); err != nil {
		db.Close()
		return nil, err
	}
	d := &DB{db: db}
	return d, d.loadKeys()
}

func (d *DB) Close() error { return d.db.Close() }

func (d *DB) Ping() error { var n int; return d.db.QueryRow("SELECT 1").Scan(&n) }

// NewSecret returns 160 random bits in URL-safe form.
func NewSecret() string {
	b := make([]byte, 20)
	rand.Read(b) // never fails: crypto/rand aborts the program instead
	return base64.RawURLEncoding.EncodeToString(b)
}

func digest(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

// ---- users and sessions ----

type User struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
	Role string `json:"role"` // admin or viewer
}

const (
	argonTime    = 2
	argonMemory  = 19 * 1024 // OWASP minimum for argon2id with t=2
	argonThreads = 1
	sessionTTL   = 12 * time.Hour
)

func hashPassword(pw string) string {
	salt := make([]byte, 16)
	rand.Read(salt)
	key := argon2.IDKey([]byte(pw), salt, argonTime, argonMemory, argonThreads, 32)
	return fmt.Sprintf("argon2id$%d$%d$%d$%s$%s", argonTime, argonMemory, argonThreads,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key))
}

func checkPassword(hash, pw string) bool {
	var t, m uint32
	var p uint8
	f := strings.Split(hash, "$")
	if len(f) != 6 || f[0] != "argon2id" {
		return false
	}
	if _, err := fmt.Sscanf(strings.Join(f[1:4], " "), "%d %d %d", &t, &m, &p); err != nil {
		return false
	}
	salt, err1 := base64.RawStdEncoding.DecodeString(f[4])
	want, err2 := base64.RawStdEncoding.DecodeString(f[5])
	if err1 != nil || err2 != nil {
		return false
	}
	return subtle.ConstantTimeCompare(argon2.IDKey([]byte(pw), salt, t, m, p, uint32(len(want))), want) == 1
}

func (d *DB) HasUsers() (bool, error) {
	var n int
	err := d.db.QueryRow("SELECT count(*) FROM users").Scan(&n)
	return n > 0, err
}

// SetUser creates a user or replaces the password and role. Existing sessions
// of the user end.
func (d *DB) SetUser(name, password, role string) error {
	if name == "" || len(name) > 64 || role != "admin" && role != "viewer" {
		return fmt.Errorf("%w: a user needs a name and the role admin or viewer", ErrInvalid)
	}
	if len(password) < 10 || len(password) > 256 {
		return fmt.Errorf("%w: a password needs 10 to 256 characters", ErrInvalid)
	}
	_, err := d.db.Exec(`INSERT INTO users(name, hash, role, created) VALUES (?1,?2,?3,?4) ON CONFLICT(name) DO UPDATE SET hash=?2, role=?3`,
		name, hashPassword(password), role, time.Now().Unix())
	if err == nil {
		_, err = d.db.Exec("DELETE FROM sessions WHERE user = (SELECT id FROM users WHERE name = ?)", name)
	}
	return err
}

func (d *DB) Users() ([]User, error) {
	rows, err := d.db.Query("SELECT id, name, role FROM users ORDER BY name")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []User{}
	for rows.Next() {
		var u User
		if err := rows.Scan(&u.ID, &u.Name, &u.Role); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// DeleteUser removes a user and their sessions. The last administrator stays,
// because nobody could manage the server afterwards.
func (d *DB) DeleteUser(id int64) error {
	res, err := d.db.Exec(`DELETE FROM users WHERE id = ?1 AND (role <> 'admin' OR (SELECT count(*) FROM users WHERE role = 'admin') > 1)`, id)
	if err := d.one(res, err); err != nil {
		return err
	}
	_, err = d.db.Exec("DELETE FROM sessions WHERE user = ?", id)
	return err
}

// decoy is verified for unknown users, so response time reveals nothing.
var decoy = sync.OnceValue(func() string { return hashPassword("decoy password") })

func (d *DB) Login(name, password string) (token string, u User, err error) {
	var hash string
	err = d.db.QueryRow("SELECT id, name, role, hash FROM users WHERE name = ?", name).Scan(&u.ID, &u.Name, &u.Role, &hash)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", User{}, err
	}
	if err != nil {
		hash = decoy()
	}
	if ok := checkPassword(hash, password); !ok || err != nil {
		return "", User{}, ErrNotFound
	}
	token = NewSecret()
	now := time.Now()
	d.db.Exec("DELETE FROM sessions WHERE expires < ?", now.Unix())
	_, err = d.db.Exec("INSERT INTO sessions(token, user, expires) VALUES (?,?,?)", digest(token), u.ID, now.Add(sessionTTL).Unix())
	return token, u, err
}

func (d *DB) Session(token string) (User, error) {
	var u User
	err := d.db.QueryRow(`SELECT u.id, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user WHERE s.token = ? AND s.expires > ?`,
		digest(token), time.Now().Unix()).Scan(&u.ID, &u.Name, &u.Role)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNotFound
	}
	return u, err
}

func (d *DB) Logout(token string) error {
	_, err := d.db.Exec("DELETE FROM sessions WHERE token = ?", digest(token))
	return err
}

// ---- keys ----

type Key struct {
	ID      int64  `json:"id"`
	Name    string `json:"name"`
	Prefix  string `json:"prefix"`
	Scope   string `json:"scope"` // ingest or read
	Created int64  `json:"created"`
}

func (d *DB) loadKeys() error {
	rows, err := d.db.Query("SELECT hash, scope FROM keys")
	if err != nil {
		return err
	}
	defer rows.Close()
	m := map[string]string{}
	for rows.Next() {
		var h, s string
		if err := rows.Scan(&h, &s); err != nil {
			return err
		}
		m[h] = s
	}
	d.mu.Lock()
	d.keys = m
	d.mu.Unlock()
	return rows.Err()
}

// AddKey stores a key by its SHA-256 only. A fast hash is right here and wrong
// for passwords: the key has 160 random bits, so it cannot be guessed.
func (d *DB) AddKey(name, scope, secret string) (Key, error) {
	k := Key{Name: name, Scope: scope, Prefix: secret[:min(6, len(secret))], Created: time.Now().Unix()}
	if name == "" || len(name) > 64 || scope != "ingest" && scope != "read" || len(secret) < 16 {
		return k, fmt.Errorf("%w: a key needs a name, the scope ingest or read, and at least 16 characters", ErrInvalid)
	}
	err := d.db.QueryRow(`INSERT INTO keys(name, prefix, hash, scope, created) VALUES (?1,?2,?3,?4,?5)
		ON CONFLICT(hash) DO UPDATE SET name=?1, scope=?4 RETURNING id`, k.Name, k.Prefix, digest(secret), k.Scope, k.Created).Scan(&k.ID)
	if err != nil {
		return k, err
	}
	return k, d.loadKeys()
}

func (d *DB) Keys() ([]Key, error) {
	rows, err := d.db.Query("SELECT id, name, prefix, scope, created FROM keys ORDER BY id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Key{}
	for rows.Next() {
		var k Key
		if err := rows.Scan(&k.ID, &k.Name, &k.Prefix, &k.Scope, &k.Created); err != nil {
			return nil, err
		}
		out = append(out, k)
	}
	return out, rows.Err()
}

func (d *DB) DeleteKey(id int64) error {
	if err := d.one(d.db.Exec("DELETE FROM keys WHERE id = ?", id)); err != nil {
		return err
	}
	return d.loadKeys()
}

func (d *DB) KeyScope(secret string) string {
	if secret == "" {
		return ""
	}
	h := digest(secret)
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.keys[h]
}

func (d *DB) one(res sql.Result, err error) error {
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

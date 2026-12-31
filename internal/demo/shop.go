// Package demo is a small online shop made of five separate processes. It is
// instrumented with the TraceFlow Go SDK and produces the telemetry behind the
// demo and the end-to-end test. Nothing here is imported by the server.
package demo

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"math/rand/v2"
	"net/http"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"

	traceflow "github.com/Nishan3411/traceflow/sdk/go"
)

var Roles = []string{"gateway", "orders", "inventory", "payment", "notification"}

type ShopConfig struct {
	Role    string
	Addr    string
	Peers   map[string]string // role -> base URL
	DataDir string
	Scale   float64 // multiplies every simulated delay
}

type shop struct {
	ShopConfig
	db    *sql.DB
	http  *http.Client
	log   *slog.Logger
	fault atomic.Bool
}

// RunShop serves one role until ctx ends.
func RunShop(ctx context.Context, c ShopConfig) error {
	if c.Scale <= 0 {
		c.Scale = 1
	}
	s := &shop{ShopConfig: c, http: traceflow.Client(&http.Client{Timeout: 60 * time.Second}), log: traceflow.Logger()}
	mux := http.NewServeMux()
	switch c.Role {
	case "gateway":
		mux.HandleFunc("POST /checkout", s.checkout)
		mux.HandleFunc("GET /products/{id}", s.product)
		mux.HandleFunc("GET /account/orders/{id}", s.orderPage)
	case "orders":
		if err := s.open("orders", "CREATE TABLE orders (id INTEGER PRIMARY KEY, sku INT, status TEXT); CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, price INT)",
			"INSERT INTO items(name, price) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 200) SELECT 'item ' || i, i*7 FROM n"); err != nil {
			return err
		}
		mux.HandleFunc("POST /orders", s.placeOrder)
		mux.HandleFunc("GET /orders/{id}", s.getOrder)
	case "inventory":
		if err := s.open("inventory", "CREATE TABLE stock (sku INTEGER PRIMARY KEY, name TEXT, available INT)",
			"INSERT INTO stock WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 200) SELECT i, 'item ' || i, 1000000 FROM n"); err != nil {
			return err
		}
		mux.HandleFunc("GET /stock/{sku}", s.stock)
		mux.HandleFunc("POST /reservations", s.reserve)
	case "payment":
		if err := s.open("ledger", "CREATE TABLE charges (id INTEGER PRIMARY KEY, amount INT, at INT)"); err != nil {
			return err
		}
		mux.HandleFunc("POST /charges", s.charge)
	case "notification":
		mux.HandleFunc("POST /emails", s.email)
	default:
		return fmt.Errorf("unknown role %q", c.Role)
	}
	outer := http.NewServeMux()
	outer.HandleFunc("GET /healthz", func(http.ResponseWriter, *http.Request) {})
	outer.HandleFunc("POST /fault", func(w http.ResponseWriter, r *http.Request) { s.fault.Store(r.URL.Query().Get("on") == "1") })
	outer.Handle("/", traceflow.Middleware(mux))
	srv := &http.Server{Addr: c.Addr, Handler: outer, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		<-ctx.Done()
		sc, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		srv.Shutdown(sc)
	}()
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	if s.db != nil {
		s.db.Close()
	}
	return nil
}

func (s *shop) open(name string, stmts ...string) (err error) {
	s.db, err = traceflow.OpenDB("sqlite", "file:"+s.DataDir+"/"+name+".db?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(OFF)", "sqlite", name)
	if err != nil {
		return err
	}
	s.db.SetMaxOpenConns(8)
	for _, q := range stmts {
		if _, err := s.db.Exec(q); err != nil {
			return err
		}
	}
	return nil
}

// work stands in for computation: a log-normal delay around ms.
func (s *shop) work(ctx context.Context, name string, ms float64) {
	if name != "" {
		_, span := traceflow.Span(ctx, name)
		defer span.End()
	}
	time.Sleep(time.Duration(ms * s.Scale * math.Exp(rand.NormFloat64()*.12) * 1e6))
}

func (s *shop) call(ctx context.Context, method, role, path string, in, out any) error {
	body, _ := json.Marshal(in)
	req, err := http.NewRequestWithContext(ctx, method, s.Peers[role]+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	resp, err := s.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		return fmt.Errorf("%s answered %d", role, resp.StatusCode)
	}
	if out != nil {
		return json.Unmarshal(b, out)
	}
	return nil
}

func reply(w http.ResponseWriter, v any) { json.NewEncoder(w).Encode(v) }

type order struct {
	ID  int64 `json:"id"`
	SKU int   `json:"sku"`
}

func (s *shop) checkout(w http.ResponseWriter, r *http.Request) {
	var o order
	json.NewDecoder(r.Body).Decode(&o)
	s.work(r.Context(), "check session", 6)
	if err := s.call(r.Context(), "POST", "orders", "/orders", o, &o); err != nil {
		http.Error(w, "checkout failed", http.StatusBadGateway)
		return
	}
	s.log.InfoContext(r.Context(), "checkout complete", "order", o.ID)
	reply(w, o)
}

func (s *shop) product(w http.ResponseWriter, r *http.Request) {
	s.work(r.Context(), "", 2)
	if err := s.call(r.Context(), "GET", "inventory", "/stock/"+r.PathValue("id"), nil, nil); err != nil {
		http.Error(w, "product unavailable", http.StatusBadGateway)
	}
}

func (s *shop) orderPage(w http.ResponseWriter, r *http.Request) {
	if err := s.call(r.Context(), "GET", "orders", "/orders/"+r.PathValue("id"), nil, nil); err != nil {
		http.Error(w, "order unavailable", http.StatusBadGateway)
	}
}

// placeOrder takes about 185 ms: 12 of its own, 35 in inventory, 105 in
// payment, 15 in notification and the rest in the database and the network.
func (s *shop) placeOrder(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var o order
	json.NewDecoder(r.Body).Decode(&o)
	s.work(ctx, "validate cart", 12)
	res, err := s.db.ExecContext(ctx, "INSERT INTO orders(sku, status) VALUES (?, 'pending')", o.SKU)
	if err != nil {
		traceflow.CaptureError(ctx, err)
		http.Error(w, "database error", http.StatusInternalServerError)
		return
	}
	o.ID, _ = res.LastInsertId()
	if err := s.call(ctx, "POST", "inventory", "/reservations", o, nil); err != nil {
		http.Error(w, "reservation failed", http.StatusBadGateway)
		return
	}
	start := time.Now()
	if err := s.call(ctx, "POST", "payment", "/charges", o, nil); err != nil {
		http.Error(w, "payment failed", http.StatusBadGateway)
		return
	}
	// A reservation is held for two seconds. A slow payment outlives it, and
	// the order then has to be priced and reserved again.
	if time.Since(start).Seconds() > 2*s.Scale {
		s.log.WarnContext(ctx, "stock reservation expired during payment", "order", o.ID)
		s.work(ctx, "reprice order", 160)
		s.call(ctx, "POST", "inventory", "/reservations", o, nil)
	}
	s.db.ExecContext(ctx, "UPDATE orders SET status = 'paid' WHERE id = ?", o.ID)
	s.call(ctx, "POST", "notification", "/emails", o, nil)
	reply(w, o)
}

// getOrder has the classic N+1 mistake: one query for the order, then one more
// for each line.
func (s *shop) getOrder(w http.ResponseWriter, r *http.Request) {
	ctx, span := traceflow.Span(r.Context(), "load order lines")
	defer span.End()
	for range 8 {
		var name string
		var price int
		s.db.QueryRowContext(ctx, "SELECT name, price FROM items WHERE id = ?", 1+rand.IntN(200)).Scan(&name, &price)
	}
}

func (s *shop) stock(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	// Written with an inlined literal on purpose. TraceFlow has to remove it.
	row := s.db.QueryRowContext(ctx, "SELECT name, available FROM stock WHERE sku = "+digits(r.PathValue("sku")))
	var name string
	var n int
	if err := row.Scan(&name, &n); err != nil {
		traceflow.CaptureError(ctx, fmt.Errorf("look up sku %s: %w", r.PathValue("sku"), &unknownSKU{r.PathValue("sku")}))
		s.log.ErrorContext(ctx, "stock lookup failed", "sku", r.PathValue("sku"))
		http.Error(w, "unknown sku", http.StatusInternalServerError)
		return
	}
	s.work(ctx, "", 4)
}

type unknownSKU struct{ sku string }

func (e *unknownSKU) Error() string { return "no stock record for sku " + e.sku }

func digits(s string) string {
	for _, c := range s {
		if c < '0' || c > '9' {
			return "0"
		}
	}
	return s
}

func (s *shop) reserve(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var o order
	json.NewDecoder(r.Body).Decode(&o)
	pick := 26.
	if s.fault.Load() {
		pick = 520
	}
	s.work(ctx, "pick warehouse", pick)
	if _, err := s.db.ExecContext(ctx, "UPDATE stock SET available = available - 1 WHERE sku = ?", o.SKU); err != nil {
		traceflow.CaptureError(ctx, err)
		http.Error(w, "database error", http.StatusInternalServerError)
	}
}

func (s *shop) charge(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	s.work(ctx, "fraud check", 18)
	if s.fault.Load() {
		s.work(ctx, "authorize card", 7400) // the injected incident
	} else {
		s.work(ctx, "authorize card", 80)
	}
	if _, err := s.db.ExecContext(ctx, "INSERT INTO charges(amount, at) VALUES (?, ?)", 100+rand.IntN(9900), time.Now().Unix()); err != nil {
		traceflow.CaptureError(ctx, err)
		http.Error(w, "database error", http.StatusInternalServerError)
	}
}

func (s *shop) email(w http.ResponseWriter, r *http.Request) {
	s.work(r.Context(), "render template", 13)
	if s.fault.Load() && rand.Float64() < .4 {
		traceflow.CaptureError(r.Context(), &relayError{})
		s.log.ErrorContext(r.Context(), "confirmation not sent")
		http.Error(w, "mail relay unavailable", http.StatusBadGateway)
	}
}

type relayError struct{}

func (*relayError) Error() string { return "mail relay refused the connection" }

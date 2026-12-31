// Package api is the HTTP interface of TraceFlow: the JSON API behind the
// dashboard, live updates, and the operational endpoints.
package api

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/Nishan3411/traceflow/internal/control"
	"github.com/Nishan3411/traceflow/internal/explain"
	"github.com/Nishan3411/traceflow/internal/hub"
	"github.com/Nishan3411/traceflow/internal/ingest"
	"github.com/Nishan3411/traceflow/internal/notify"
	"github.com/Nishan3411/traceflow/internal/store"
	"github.com/Nishan3411/traceflow/internal/telemetry"
)

type Server struct {
	Store    store.Store
	DB       *control.DB
	Hub      *hub.Hub
	Pipe     *ingest.Pipeline
	Receiver *ingest.Receiver
	Notify   *notify.Dispatcher
	Explain  *explain.Explainer
	Metrics  *telemetry.Metrics
	Log      *slog.Logger
	UI       http.Handler

	Version      string
	MetricsToken string
	SecureCookie bool
	TrustProxy   bool
	Info         map[string]any // static settings shown on the status page

	quit    chan struct{}
	limiter limiter
	argon   chan struct{} // bounds concurrent password hashing (19 MiB each)
}

type ctxKey struct{}

func (s *Server) Handler() http.Handler {
	s.quit = make(chan struct{})
	s.argon = make(chan struct{}, 4)
	mux := http.NewServeMux()
	s.Receiver.Register(mux)

	mux.HandleFunc("GET /healthz", s.health)
	prom := promhttp.HandlerFor(s.Metrics.Registry, promhttp.HandlerOpts{})
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, r *http.Request) {
		if s.MetricsToken != "" && r.Header.Get("Authorization") != "Bearer "+s.MetricsToken {
			writeErr(w, http.StatusUnauthorized, "metrics token required")
			return
		}
		prom.ServeHTTP(w, r)
	})

	mux.HandleFunc("POST /api/v1/login", s.login)
	mux.HandleFunc("POST /api/v1/logout", s.logout)

	view := func(p string, h func(*http.Request) (any, error)) {
		mux.HandleFunc("GET /api/v1/"+p, s.handle("GET "+p, "viewer", h))
	}
	admin := func(method, p string, h func(*http.Request) (any, error)) {
		mux.HandleFunc(method+" /api/v1/"+p, s.handle(method+" "+p, "admin", h))
	}
	view("me", func(r *http.Request) (any, error) { return userOf(r), nil })
	view("status", s.status)
	view("overview", s.overview)
	view("services", s.services)
	view("endpoints", s.endpoints)
	view("timeseries", s.timeseries)
	view("traces", s.traces)
	view("traces/{id}", s.trace)
	view("map", s.serviceMap)
	view("queries", s.queries)
	view("nplusone", s.nplusone)
	view("errors", s.errorGroups)
	view("errors/{id}", s.errorGroup)
	admin("PATCH", "errors/{id}", s.patchError)
	view("logs", s.logs)
	view("logs/volume", s.logVolume)
	view("distribution", s.distribution)
	view("metrics", s.metricNames)
	view("metrics/query", s.metricQuery)
	view("hosts", s.hosts)
	view("rootcause", s.rootCause)
	mux.HandleFunc("POST /api/v1/explain", s.handle("POST explain", "viewer", s.explain))
	view("alerts", s.alerts)
	view("alerts/{id}", s.alert)
	view("rules", func(*http.Request) (any, error) { return wrap("rules")(s.DB.Rules()) })
	admin("POST", "rules", s.saveRule)
	admin("PUT", "rules/{id}", s.saveRule)
	admin("DELETE", "rules/{id}", s.deleteRule)
	view("dashboards", func(*http.Request) (any, error) { return wrap("dashboards")(s.DB.Dashboards()) })
	admin("POST", "dashboards", s.saveDashboard)
	admin("PUT", "dashboards/{id}", s.saveDashboard)
	admin("DELETE", "dashboards/{id}", s.deleteDashboard)
	admin("GET", "keys", func(*http.Request) (any, error) { return wrap("keys")(s.DB.Keys()) })
	admin("POST", "keys", s.addKey)
	admin("DELETE", "keys/{id}", s.deleteKey)
	admin("GET", "users", func(*http.Request) (any, error) { return wrap("users")(s.DB.Users()) })
	admin("POST", "users", s.saveUser)
	admin("DELETE", "users/{id}", s.deleteUser)
	mux.HandleFunc("GET /api/v1/events", s.events)
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) { writeErr(w, http.StatusNotFound, "no such endpoint") })
	mux.Handle("/", s.UI)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("X-Frame-Options", "DENY")
		mux.ServeHTTP(w, r)
	})
}

// StopStreams ends live-update connections, which would otherwise keep a
// graceful shutdown waiting.
func (s *Server) StopStreams() { close(s.quit) }

type httpError struct {
	code int
	msg  string
}

func (e *httpError) Error() string { return e.msg }

func bad(msg string) error { return &httpError{http.StatusBadRequest, msg} }

func wrap(key string) func(v any, err error) (any, error) {
	return func(v any, err error) (any, error) { return map[string]any{key: v}, err }
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

// handle authenticates, authorises, runs h and renders its result.
func (s *Server) handle(route, role string, h func(*http.Request) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		code := http.StatusOK
		defer func() {
			s.Metrics.APITime.WithLabelValues(route, strconv.Itoa(code)).Observe(time.Since(start).Seconds())
		}()
		fail := func(c int, msg string) { code = c; writeErr(w, c, msg) }
		u, viaCookie, ok := s.authenticate(r)
		if !ok {
			fail(http.StatusUnauthorized, "sign in required")
			return
		}
		if role == "admin" && u.Role != "admin" {
			fail(http.StatusForbidden, "this needs the admin role")
			return
		}
		if r.Method != http.MethodGet {
			if viaCookie && !sameOrigin(r) {
				fail(http.StatusForbidden, "cross-origin request refused")
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
		}
		ctx, cancel := context.WithTimeout(context.WithValue(r.Context(), ctxKey{}, u), 60*time.Second)
		defer cancel()
		v, err := h(r.WithContext(ctx))
		var he *httpError
		switch {
		case err == nil:
			writeJSON(w, code, v)
		case errors.As(err, &he):
			fail(he.code, he.msg)
		case errors.Is(err, store.ErrNotFound), errors.Is(err, control.ErrNotFound):
			fail(http.StatusNotFound, "not found")
		case errors.Is(err, control.ErrInvalid):
			fail(http.StatusBadRequest, strings.TrimPrefix(err.Error(), "invalid: "))
		case r.Context().Err() != nil: // the client went away
			code = 499
		default:
			s.Log.Error("request failed", "route", route, "error", err)
			fail(http.StatusInternalServerError, "internal error")
		}
	}
}

const cookieName = "traceflow_session"

func (s *Server) authenticate(r *http.Request) (u control.User, viaCookie, ok bool) {
	if c, err := r.Cookie(cookieName); err == nil {
		if u, err := s.DB.Session(c.Value); err == nil {
			return u, true, true
		}
	}
	if k, found := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); found && s.DB.KeyScope(k) == "read" {
		return control.User{Name: "api key", Role: "viewer"}, false, true
	}
	return control.User{}, false, false
}

func userOf(r *http.Request) control.User {
	u, _ := r.Context().Value(ctxKey{}).(control.User)
	return u
}

// sameOrigin is a second line of defence behind the SameSite cookie.
func sameOrigin(r *http.Request) bool {
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" {
		return site == "same-origin" || site == "none"
	}
	o := r.Header.Get("Origin")
	if o == "" {
		return true // not a browser
	}
	u, err := url.Parse(o)
	return err == nil && u.Host == r.Host
}

func (s *Server) clientIP(r *http.Request) string {
	if s.TrustProxy {
		// The last entry was added by our own proxy; earlier ones are claims.
		if f := strings.Split(r.Header.Get("X-Forwarded-For"), ","); f[len(f)-1] != "" {
			return strings.TrimSpace(f[len(f)-1])
		}
	}
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	return host
}

// limiter slows down password guessing: ten failures within five minutes from
// one address block it until the window has passed.
type limiter struct {
	mu   sync.Mutex
	fail map[string][]time.Time
}

const maxFailures = 10

func (l *limiter) blocked(k string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	cut := time.Now().Add(-5 * time.Minute)
	f := l.fail[k]
	for len(f) > 0 && f[0].Before(cut) {
		f = f[1:]
	}
	if len(f) == 0 {
		delete(l.fail, k)
	} else {
		l.fail[k] = f
	}
	return len(f) >= maxFailures
}

func (l *limiter) failed(k string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.fail == nil || len(l.fail) > 10_000 {
		l.fail = map[string][]time.Time{}
	}
	l.fail[k] = append(l.fail[k], time.Now())
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	if !sameOrigin(r) {
		writeErr(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	var in struct{ User, Password string }
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, "expected a JSON body with user and password")
		return
	}
	ip := s.clientIP(r)
	if s.limiter.blocked(ip) {
		w.Header().Set("Retry-After", "300")
		writeErr(w, http.StatusTooManyRequests, "too many failed attempts, try again in a few minutes")
		return
	}
	s.argon <- struct{}{}
	token, u, err := s.DB.Login(in.User, in.Password)
	<-s.argon
	if errors.Is(err, control.ErrNotFound) {
		s.limiter.failed(ip)
		writeErr(w, http.StatusUnauthorized, "wrong user or password")
		return
	}
	if err != nil {
		s.Log.Error("login", "error", err)
		writeErr(w, http.StatusInternalServerError, "internal error")
		return
	}
	s.cookie(w, token, 12*3600)
	writeJSON(w, http.StatusOK, u)
}

func (s *Server) cookie(w http.ResponseWriter, v string, age int) {
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: v, Path: "/", MaxAge: age, HttpOnly: true, Secure: s.SecureCookie, SameSite: http.SameSiteStrictMode})
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(cookieName); err == nil && sameOrigin(r) {
		s.DB.Logout(c.Value)
	}
	s.cookie(w, "", -1)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	// Read both databases, so that "ok" means requests can be served.
	_, err := s.Store.Logs(ctx, store.LogQuery{From: 0, To: 1, Limit: 1})
	if err == nil {
		err = s.DB.Ping()
	}
	if err != nil {
		s.Log.Error("health check", "error", err)
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unavailable"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "version": s.Version})
}

// events streams changes as server-sent events. They carry just enough for a
// page to decide whether to refetch.
func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.authenticate(r); !ok {
		writeErr(w, http.StatusUnauthorized, "sign in required")
		return
	}
	rc := http.NewResponseController(w)
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	ch, cancel := s.Hub.Subscribe()
	defer cancel()
	s.Metrics.Streams.Inc()
	defer s.Metrics.Streams.Dec()
	w.Write([]byte("retry: 2000\n\n"))
	rc.Flush()
	beat := time.NewTicker(15 * time.Second)
	defer beat.Stop()
	for {
		var out []byte
		select {
		case <-r.Context().Done():
			return
		case <-s.quit:
			return
		case <-beat.C:
			out = []byte(": keep-alive\n\n")
		case e := <-ch:
			b, err := json.Marshal(e.Data)
			if err != nil {
				continue
			}
			out = append(append([]byte("event: "+e.Type+"\ndata: "), b...), "\n\n"...)
		}
		rc.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if _, err := w.Write(out); err != nil {
			return
		}
		if rc.Flush() != nil {
			return
		}
	}
}

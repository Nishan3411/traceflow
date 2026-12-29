package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/mail"
	"time"

	"github.com/Nishan3411/traceflow/internal/alert"
	"github.com/Nishan3411/traceflow/internal/api"
	"github.com/Nishan3411/traceflow/internal/control"
	"github.com/Nishan3411/traceflow/internal/explain"
	"github.com/Nishan3411/traceflow/internal/hostmon"
	"github.com/Nishan3411/traceflow/internal/hub"
	"github.com/Nishan3411/traceflow/internal/ingest"
	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/notify"
	"github.com/Nishan3411/traceflow/internal/store"
	"github.com/Nishan3411/traceflow/internal/store/sqlite"
	"github.com/Nishan3411/traceflow/internal/telemetry"
	"github.com/Nishan3411/traceflow/internal/webui"
)

// Run starts everything, serves until ctx ends, and then shuts down in the
// order that loses nothing: stop accepting, drain the queue, settle, close.
func Run(ctx context.Context, c Config, version string, log *slog.Logger, console io.Writer) (err error) {
	db, err := control.Open(c.ControlPath())
	if err != nil {
		return err
	}
	defer db.Close()
	if err := bootstrap(db, c, console); err != nil {
		return err
	}
	st, err := sqlite.Open(sqlite.Options{Path: c.TelemetryPath(), Bucket: c.Bucket, FineFor: c.Fine, MidFor: c.Mid, CoarseFor: c.Coarse,
		SpansFor: c.SpanRetention, LogsFor: c.LogRetention, MaxBytes: int64(c.MaxDBMB) << 20, EdgeTTL: c.EdgeTTL, NPlusOneIdle: min(10*time.Second, c.EdgeTTL)})
	if err != nil {
		return err
	}
	defer st.Close()

	m := telemetry.New()
	h := hub.New()
	written := &rate{}
	pipe := ingest.New(st, m, log, ingest.Options{QueueRecords: c.QueueRecords}, func(w store.Written) {
		written.add(w)
		for _, g := range w.NewErrors {
			g.Stack = ""
			h.Publish("error", g)
		}
	})
	defer pipe.Close()

	disp := notify.NewDispatcher(db, m, log, channels(c)...)
	eng, err := alert.New(st, db, m, log, alert.Options{Every: c.EvalInterval, Settle: min(2*time.Second, c.Bucket)}, disp.Names, func(a *control.Alert) {
		h.Publish("alert", a)
		disp.Wake()
	})
	if err != nil {
		return err
	}

	recv := &ingest.Receiver{Pipe: pipe, Metrics: m, MaxBytes: int64(c.MaxBodyMB) << 20,
		Auth: func(k string) bool { return db.KeyScope(k) == "ingest" }}
	srv := &api.Server{Store: st, DB: db, Hub: h, Pipe: pipe, Receiver: recv, Notify: disp, Explain: explain.New(c.AnthropicKey, c.AnthropicModel),
		Metrics: m, Log: log, UI: webui.Handler(), Version: version, MetricsToken: c.MetricsToken, SecureCookie: c.SecureCookie, TrustProxy: c.TrustProxy,
		Info: map[string]any{"bucket": c.Bucket.String(), "span_retention": c.SpanRetention.String(), "log_retention": c.LogRetention.String(),
			"hour_rollups": c.Coarse.String(), "max_db_mb": c.MaxDBMB, "grpc": c.GRPCAddr, "eval_interval": c.EvalInterval.String()}}
	hs := &http.Server{Handler: srv.Handler(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: time.Minute, IdleTimeout: 2 * time.Minute, MaxHeaderBytes: 32 << 10,
		ErrorLog: slog.NewLogLogger(log.Handler(), slog.LevelDebug)}

	ln, err := net.Listen("tcp", c.Addr)
	if err != nil {
		return err
	}
	failed := make(chan error, 2)
	go func() {
		if err := hs.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
			failed <- err
		}
	}()
	gs := recv.GRPC()
	if c.GRPCAddr != "off" {
		gl, err := net.Listen("tcp", c.GRPCAddr)
		if err != nil {
			hs.Close()
			return err
		}
		go func() {
			if err := gs.Serve(gl); err != nil {
				failed <- err
			}
		}()
	}
	log.Info("listening", "http", ln.Addr().String(), "grpc", c.GRPCAddr, "data", c.DataDir, "version", version)

	bg, stop := context.WithCancel(context.Background())
	defer stop()
	done := make(chan struct{}, 5)
	start := func(f func()) { go func() { f(); done <- struct{}{} }() }
	start(func() { eng.Run(bg) })
	start(func() { disp.Run(bg) })
	start(func() { housekeeping(bg, st, db, m, log) })
	start(func() { ticker(bg, h, written) })
	start(func() {
		hostmon.New("traceflow", c.HostName).Run(bg, c.HostInterval, func(p []*model.MetricPoint) { pipe.Submit(&store.Batch{Metrics: p}) })
	})

	select {
	case <-ctx.Done():
		log.Info("shutting down")
	case err = <-failed:
	}
	srv.StopStreams()
	sc, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if e := hs.Shutdown(sc); e != nil {
		log.Warn("open connections were cut", "error", e)
		hs.Close()
	}
	grpcDone := make(chan struct{})
	go func() { gs.GracefulStop(); close(grpcDone) }()
	select {
	case <-grpcDone:
	case <-sc.Done():
		gs.Stop()
	}
	stop()
	for range cap(done) {
		<-done
	}
	pipe.Close() // writes everything that was acknowledged
	if e := st.Settle(context.Background(), time.Now().UnixNano()); e != nil {
		log.Warn("settle", "error", e)
	}
	log.Info("stopped")
	return err
}

// bootstrap creates the first administrator, an ingest key and default rules.
// Generated secrets are printed once and stored only as hashes.
func bootstrap(db *control.DB, c Config, console io.Writer) error {
	has, err := db.HasUsers()
	if err != nil {
		return err
	}
	if c.IngestKey != "" {
		if _, err := db.AddKey("from environment", "ingest", c.IngestKey); err != nil {
			return fmt.Errorf("TRACEFLOW_INGEST_KEY: %w", err)
		}
	}
	if has {
		return nil
	}
	pw := c.AdminPassword
	if pw == "" {
		pw = control.NewSecret()
	}
	if err := db.SetUser("admin", pw, "admin"); err != nil {
		return fmt.Errorf("TRACEFLOW_ADMIN_PASSWORD: %w", err)
	}
	for _, r := range alert.Defaults() {
		if _, err := db.SaveRule(r); err != nil {
			return err
		}
	}
	if c.AdminPassword == "" {
		fmt.Fprintf(console, "\n  First start. These are shown only once:\n\n    user      admin\n    password  %s\n", pw)
	}
	if c.IngestKey == "" {
		key := "tf_ingest_" + control.NewSecret()
		if _, err := db.AddKey("default", "ingest", key); err != nil {
			return err
		}
		fmt.Fprintf(console, "    ingest    %s\n\n  Point any OpenTelemetry SDK at TraceFlow with:\n\n    export OTEL_EXPORTER_OTLP_ENDPOINT=http://%s\n    export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\n    export OTEL_EXPORTER_OTLP_HEADERS=\"authorization=Bearer %s\"\n\n", key, c.Addr, key)
	}
	return nil
}

func channels(c Config) (out []notify.Channel) {
	if c.WebhookURL != "" {
		out = append(out, notify.Webhook{URL: c.WebhookURL, Secret: c.WebhookSecret, PublicURL: c.PublicURL})
	}
	if c.SMTPAddr != "" {
		var to []string
		addrs, _ := mail.ParseAddressList(c.SMTPTo) // validated with the config
		for _, a := range addrs {
			to = append(to, a.Address)
		}
		out = append(out, notify.Email{Addr: c.SMTPAddr, From: c.SMTPFrom, To: to, Username: c.SMTPUser, Password: c.SMTPPassword, PublicURL: c.PublicURL})
	}
	if c.SentinelXURL != "" {
		out = append(out, notify.SentinelX{URL: c.SentinelXURL, Token: c.SentinelXToken, Host: c.HostName})
	}
	return out
}

func housekeeping(ctx context.Context, st store.Store, db *control.DB, m *telemetry.Metrics, log *slog.Logger) {
	settle, clean := time.NewTicker(time.Second), time.NewTicker(time.Minute)
	defer settle.Stop()
	defer clean.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-settle.C:
			if err := st.Settle(ctx, now.UnixNano()); err != nil && ctx.Err() == nil {
				log.Error("settle", "error", err)
			}
		case now := <-clean.C:
			rep, err := st.Maintain(ctx, now.UnixNano())
			if err != nil && ctx.Err() == nil {
				log.Error("maintenance", "error", err)
			}
			for k, n := range map[string]int64{"spans": rep.SpansDeleted, "logs": rep.LogsDeleted, "rollups_merged": rep.RollupsCompacted, "rollups": rep.RollupsDeleted} {
				m.Maintained.WithLabelValues(k).Add(float64(n))
			}
			if err := db.Prune(now.Add(-90 * 24 * time.Hour).UnixNano()); err != nil {
				log.Error("prune", "error", err)
			}
			if s, err := st.Stats(ctx); err == nil {
				m.StoreBytes.Set(float64(s.Bytes))
				m.Unpaired.Set(float64(s.EdgesUnpaired))
			}
		}
	}
}

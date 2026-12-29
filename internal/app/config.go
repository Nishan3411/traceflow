// Package app wires the components together and owns their lifecycle.
package app

import (
	"errors"
	"fmt"
	"net"
	"net/mail"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Config comes from environment variables only. .env.example documents them.
type Config struct {
	Addr     string // TRACEFLOW_ADDR
	GRPCAddr string // TRACEFLOW_GRPC_ADDR, "off" disables it
	DataDir  string // TRACEFLOW_DATA_DIR
	LogLevel string

	AdminPassword string
	IngestKey     string
	MetricsToken  string
	SecureCookie  bool
	TrustProxy    bool
	PublicURL     string
	HostName      string

	Bucket        time.Duration
	SpanRetention time.Duration
	LogRetention  time.Duration
	Fine, Mid     time.Duration
	Coarse        time.Duration
	MaxDBMB       int
	MaxBodyMB     int
	QueueRecords  int
	EdgeTTL       time.Duration

	EvalInterval time.Duration
	HostInterval time.Duration

	WebhookURL, WebhookSecret                          string
	SMTPAddr, SMTPFrom, SMTPTo, SMTPUser, SMTPPassword string
	SentinelXURL, SentinelXToken                       string
	AnthropicKey, AnthropicModel                       string
}

type env struct{ errs []error }

func (e *env) str(k, def string) string {
	if v := strings.TrimSpace(os.Getenv(k)); v != "" {
		return v
	}
	return def
}

func (e *env) dur(k string, def time.Duration) time.Duration {
	v := e.str(k, "")
	if v == "" {
		return def
	}
	d, err := time.ParseDuration(v)
	if days, ok := strings.CutSuffix(v, "d"); ok {
		var n int
		n, err = strconv.Atoi(days)
		d = time.Duration(n) * 24 * time.Hour
	}
	if err != nil || d <= 0 {
		e.errs = append(e.errs, fmt.Errorf("%s: %q is not a duration such as 30s, 12h or 7d", k, v))
	}
	return d
}

func (e *env) num(k string, def int) int {
	v := e.str(k, "")
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 {
		e.errs = append(e.errs, fmt.Errorf("%s: %q is not a number", k, v))
	}
	return n
}

func (e *env) flag(k string) bool {
	v := e.str(k, "false")
	b, err := strconv.ParseBool(v)
	if err != nil {
		e.errs = append(e.errs, fmt.Errorf("%s: %q is not true or false", k, v))
	}
	return b
}

func FromEnv() (Config, error) {
	e := &env{}
	host, _ := os.Hostname()
	c := Config{
		Addr:     e.str("TRACEFLOW_ADDR", "127.0.0.1:7400"),
		GRPCAddr: e.str("TRACEFLOW_GRPC_ADDR", "127.0.0.1:7401"),
		DataDir:  e.str("TRACEFLOW_DATA_DIR", "data"),
		LogLevel: e.str("TRACEFLOW_LOG_LEVEL", "info"),

		AdminPassword: e.str("TRACEFLOW_ADMIN_PASSWORD", ""),
		IngestKey:     e.str("TRACEFLOW_INGEST_KEY", ""),
		MetricsToken:  e.str("TRACEFLOW_METRICS_TOKEN", ""),
		SecureCookie:  e.flag("TRACEFLOW_SECURE_COOKIE"),
		TrustProxy:    e.flag("TRACEFLOW_TRUST_PROXY"),
		PublicURL:     e.str("TRACEFLOW_PUBLIC_URL", ""),
		HostName:      e.str("TRACEFLOW_HOST_NAME", host),

		Bucket:        e.dur("TRACEFLOW_BUCKET", 10*time.Second),
		SpanRetention: e.dur("TRACEFLOW_SPAN_RETENTION", 7*24*time.Hour),
		LogRetention:  e.dur("TRACEFLOW_LOG_RETENTION", 7*24*time.Hour),
		Fine:          e.dur("TRACEFLOW_FINE_ROLLUPS", 3*time.Hour),
		Mid:           e.dur("TRACEFLOW_MINUTE_ROLLUPS", 3*24*time.Hour),
		Coarse:        e.dur("TRACEFLOW_HOUR_ROLLUPS", 90*24*time.Hour),
		MaxDBMB:       e.num("TRACEFLOW_MAX_DB_MB", 0),
		MaxBodyMB:     e.num("TRACEFLOW_MAX_BODY_MB", 16),
		QueueRecords:  e.num("TRACEFLOW_QUEUE_RECORDS", 200_000),
		EdgeTTL:       e.dur("TRACEFLOW_EDGE_WAIT", 30*time.Second),
		EvalInterval:  e.dur("TRACEFLOW_EVAL_INTERVAL", 5*time.Second),
		HostInterval:  e.dur("TRACEFLOW_HOST_INTERVAL", 5*time.Second),

		WebhookURL:     e.str("TRACEFLOW_WEBHOOK_URL", ""),
		WebhookSecret:  e.str("TRACEFLOW_WEBHOOK_SECRET", ""),
		SMTPAddr:       e.str("TRACEFLOW_SMTP_ADDR", ""),
		SMTPFrom:       e.str("TRACEFLOW_SMTP_FROM", ""),
		SMTPTo:         e.str("TRACEFLOW_SMTP_TO", ""),
		SMTPUser:       e.str("TRACEFLOW_SMTP_USER", ""),
		SMTPPassword:   e.str("TRACEFLOW_SMTP_PASSWORD", ""),
		SentinelXURL:   e.str("SENTINELX_URL", ""),
		SentinelXToken: e.str("SENTINELX_TOKEN", ""),
		AnthropicKey:   e.str("ANTHROPIC_API_KEY", ""),
		AnthropicModel: e.str("TRACEFLOW_CLAUDE_MODEL", "claude-opus-5-6"),
	}
	e.errs = append(e.errs, c.validate()...)
	return c, errors.Join(e.errs...)
}

func (c *Config) validate() (errs []error) {
	add := func(f string, a ...any) { errs = append(errs, fmt.Errorf(f, a...)) }
	if c.Bucket < time.Second || time.Minute%c.Bucket != 0 {
		add("TRACEFLOW_BUCKET: must be at least 1s and divide one minute evenly")
	}
	if c.MaxBodyMB < 1 || c.MaxBodyMB > 256 {
		add("TRACEFLOW_MAX_BODY_MB: must be 1 to 256")
	}
	for k, v := range map[string]string{"TRACEFLOW_WEBHOOK_URL": c.WebhookURL, "SENTINELX_URL": c.SentinelXURL, "TRACEFLOW_PUBLIC_URL": c.PublicURL} {
		if v == "" {
			continue
		}
		if u, err := url.Parse(v); err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" {
			add("%s: must be an http or https URL", k)
		}
	}
	if c.SentinelXURL != "" && c.SentinelXToken == "" {
		add("SENTINELX_TOKEN: required when SENTINELX_URL is set")
	}
	if c.SMTPAddr != "" {
		if _, _, err := net.SplitHostPort(c.SMTPAddr); err != nil {
			add("TRACEFLOW_SMTP_ADDR: must look like host:587")
		}
		if _, err := mail.ParseAddress(c.SMTPFrom); err != nil {
			add("TRACEFLOW_SMTP_FROM: must be an e-mail address")
		}
		if _, err := mail.ParseAddressList(c.SMTPTo); err != nil {
			add("TRACEFLOW_SMTP_TO: must be one or more e-mail addresses, separated by commas")
		}
	}
	return errs
}

func (c *Config) TelemetryPath() string { return filepath.Join(c.DataDir, "telemetry.db") }
func (c *Config) ControlPath() string   { return filepath.Join(c.DataDir, "control.db") }

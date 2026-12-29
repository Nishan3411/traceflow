// Package notify delivers alert notifications from a durable outbox.
package notify

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/mail"
	"net/smtp"
	"strconv"
	"strings"
	"time"

	"github.com/Nishan3411/traceflow/internal/control"
	"github.com/Nishan3411/traceflow/internal/rootcause"
	"github.com/Nishan3411/traceflow/internal/telemetry"
)

type Channel interface {
	Name() string
	Send(ctx context.Context, d control.Delivery, a *control.Alert) error
}

// Dispatcher retries each delivery with exponential backoff. Delivery is at
// least once: a crash between sending and recording it sends it again, and the
// delivery ID lets a receiver recognise that.
type Dispatcher struct {
	DB       *control.DB
	Channels map[string]Channel
	Metrics  *telemetry.Metrics
	Log      *slog.Logger
	Every    time.Duration
	wake     chan struct{}
}

const maxAttempts = 10

func NewDispatcher(db *control.DB, m *telemetry.Metrics, log *slog.Logger, chans ...Channel) *Dispatcher {
	d := &Dispatcher{DB: db, Channels: map[string]Channel{}, Metrics: m, Log: log, Every: 2 * time.Second, wake: make(chan struct{}, 1)}
	for _, c := range chans {
		d.Channels[c.Name()] = c
	}
	return d
}

func (d *Dispatcher) Names() []string {
	out := []string{}
	for _, n := range []string{"webhook", "email", "sentinelx"} {
		if d.Channels[n] != nil {
			out = append(out, n)
		}
	}
	return out
}

func (d *Dispatcher) Wake() {
	select {
	case d.wake <- struct{}{}:
	default:
	}
}

func (d *Dispatcher) Run(ctx context.Context) {
	t := time.NewTicker(d.Every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-d.wake:
		}
		for d.drain(ctx) && ctx.Err() == nil {
		}
	}
}

// drain sends what is due and reports whether anything was delivered, because
// a success may unblock a later message for the same alert.
func (d *Dispatcher) drain(ctx context.Context) bool {
	due, err := d.DB.DueDeliveries(time.Now().UnixNano(), 50)
	if err != nil {
		d.Log.Error("read outbox", "error", err)
		return false
	}
	progress := false
	for _, x := range due {
		if ctx.Err() != nil {
			return false
		}
		x.Attempts++
		err := d.send(ctx, x)
		now := time.Now()
		x.Updated, x.State, x.Error = now.UnixNano(), "sent", ""
		next, result := int64(0), "sent"
		if err != nil {
			x.State, x.Error, result = "queued", truncate(err.Error(), 300), "error"
			if x.Attempts >= maxAttempts || d.Channels[x.Channel] == nil {
				x.State, result = "failed", "gave_up"
			}
			backoff := min(time.Second<<(x.Attempts-1), 5*time.Minute)
			next = now.Add(backoff).UnixNano()
			d.Log.Warn("notification failed", "channel", x.Channel, "alert", x.AlertID, "attempt", x.Attempts, "error", err)
		}
		d.Metrics.Notify.WithLabelValues(x.Channel, result).Inc()
		if err := d.DB.FinishDelivery(x, next); err != nil {
			d.Log.Error("record delivery", "error", err)
			return false
		}
		progress = progress || x.State != "queued"
	}
	return progress
}

func (d *Dispatcher) send(ctx context.Context, x control.Delivery) error {
	c := d.Channels[x.Channel]
	if c == nil {
		return fmt.Errorf("channel %q is no longer configured", x.Channel)
	}
	var a control.Alert
	if err := json.Unmarshal(x.Payload, &a); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return c.Send(ctx, x, &a)
}

func truncate(s string, n int) string {
	if len(s) > n {
		return strings.ToValidUTF8(s[:n], "")
	}
	return s
}

// Title is the one-line form used as e-mail subject and event message.
func Title(event string, a *control.Alert) string {
	where := strings.TrimSpace(a.Service + " " + a.Op)
	if where == "" {
		where = a.Host
	}
	return strings.Join(strings.Fields(fmt.Sprintf("[%s] %s: %s", strings.ToUpper(event), a.Rule, where)), " ")
}

var client = &http.Client{
	Timeout: 10 * time.Second,
	// The configured URL was chosen by an administrator. A redirect was not,
	// and could forward the signature or token somewhere else.
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func post(ctx context.Context, url string, body []byte, header map[string]string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "traceflow")
	for k, v := range header {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("receiver answered %s", resp.Status)
	}
	return nil
}

// Webhook posts JSON. With a secret set, X-TraceFlow-Signature carries the
// HMAC-SHA256 of "timestamp.body", so that a receiver can reject forged and
// replayed requests.
type Webhook struct {
	URL, Secret, PublicURL string
}

func (Webhook) Name() string { return "webhook" }

func (w Webhook) Send(ctx context.Context, d control.Delivery, a *control.Alert) error {
	p := map[string]any{"event": d.Event, "title": Title(d.Event, a), "alert": a}
	if w.PublicURL != "" {
		p["url"] = alertURL(w.PublicURL, a)
	}
	body, err := json.Marshal(p)
	if err != nil {
		return err
	}
	h := map[string]string{"X-TraceFlow-Delivery": strconv.FormatInt(d.ID, 10)}
	if w.Secret != "" {
		ts := strconv.FormatInt(time.Now().Unix(), 10)
		h["X-TraceFlow-Timestamp"] = ts
		h["X-TraceFlow-Signature"] = "sha256=" + Sign(w.Secret, ts, body)
	}
	return post(ctx, w.URL, body, h)
}

func Sign(secret, ts string, body []byte) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(ts + "."))
	m.Write(body)
	return hex.EncodeToString(m.Sum(nil))
}

func alertURL(base string, a *control.Alert) string {
	return strings.TrimRight(base, "/") + "/alerts/?id=" + strconv.FormatInt(a.ID, 10)
}

// SentinelX forwards alerts as security events to a SentinelX SIEM.
type SentinelX struct {
	URL, Token, Host string
}

func (SentinelX) Name() string { return "sentinelx" }

func (s SentinelX) Send(ctx context.Context, d control.Delivery, a *control.Alert) error {
	severity := map[string]string{"critical": "critical", "warning": "medium"}[a.Severity]
	if severity == "" {
		severity = "info"
	}
	at, outcome := a.FiredNS, "failure"
	if d.Event == control.StateResolved {
		at, outcome, severity = a.ResolvedNS, "success", "info"
	}
	attrs := map[string]string{
		"alert_id": strconv.FormatInt(a.ID, 10), "delivery_id": strconv.FormatInt(d.ID, 10), "rule": a.Rule, "metric": a.Metric,
		"service": a.Service, "operation": a.Op, "value": strconv.FormatFloat(a.Value, 'g', 6, 64), "expected": strconv.FormatFloat(a.Expected, 'g', 6, 64),
	}
	if rc := a.RootCause; rc != nil && rc.Confidence != "none" && len(rc.Services) > 0 {
		attrs["likely_contributor"], attrs["contributor_confidence"] = rc.Services[0].Service, rc.Confidence
	}
	host := a.Host
	if host == "" {
		host = s.Host
	}
	body, err := json.Marshal([]map[string]any{{
		"timestamp": time.Unix(0, at).UTC().Format(time.RFC3339Nano), "source": "traceflow", "host": host, "user": "",
		"action": "alert." + d.Event, "outcome": outcome, "severity": severity, "src_ip": "",
		"message": Title(d.Event, a) + ". " + a.Summary, "attributes": attrs,
	}})
	if err != nil {
		return err
	}
	return post(ctx, strings.TrimRight(s.URL, "/")+"/api/v1/ingest/events", body, map[string]string{"Authorization": "Bearer " + s.Token})
}

type Email struct {
	Addr               string // host:port
	From               string
	To                 []string
	Username, Password string
	PublicURL          string
}

func (Email) Name() string { return "email" }

// Send speaks SMTP itself, rather than through smtp.SendMail, to get a
// deadline. STARTTLS is used whenever offered, and PlainAuth refuses to send
// the password over an unencrypted connection to any host but localhost.
func (e Email) Send(ctx context.Context, d control.Delivery, a *control.Alert) error {
	host, _, err := net.SplitHostPort(e.Addr)
	if err != nil {
		return err
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", e.Addr)
	if err != nil {
		return err
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		conn.SetDeadline(dl)
	}
	c, err := smtp.NewClient(conn, host)
	if err != nil {
		return err
	}
	defer c.Close()
	if ok, _ := c.Extension("STARTTLS"); ok {
		if err := c.StartTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}); err != nil {
			return err
		}
	}
	if e.Username != "" {
		if err := c.Auth(smtp.PlainAuth("", e.Username, e.Password, host)); err != nil {
			return err
		}
	}
	from, err := mail.ParseAddress(e.From)
	if err != nil {
		return err
	}
	if err := c.Mail(from.Address); err != nil {
		return err
	}
	for _, to := range e.To {
		addr, err := mail.ParseAddress(to)
		if err != nil {
			return err
		}
		if err := c.Rcpt(addr.Address); err != nil {
			return err
		}
	}
	w, err := c.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write(e.message(d, a, from)); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return c.Quit()
}

func (e Email) message(d control.Delivery, a *control.Alert, from *mail.Address) []byte {
	var b strings.Builder
	line := func(f string, v ...any) { fmt.Fprintf(&b, f+"\r\n", v...) }
	line("From: %s", from.String())
	line("To: %s", strings.Join(e.To, ", "))
	// Service names come from telemetry. Title removes line breaks and the
	// encoder escapes the rest, so they cannot add headers.
	line("Subject: %s", mime.QEncoding.Encode("utf-8", Title(d.Event, a)))
	line("Date: %s", time.Now().Format(time.RFC1123Z))
	line("Message-ID: <traceflow-%d-%d@%s>", a.ID, d.ID, "traceflow.invalid")
	line("MIME-Version: 1.0")
	line("Content-Type: text/plain; charset=utf-8")
	line("Content-Transfer-Encoding: 8bit")
	line("")
	line("%s", oneLine(a.Summary))
	line("")
	line("Severity:  %s", a.Severity)
	line("Started:   %s", time.Unix(0, a.OnsetNS).UTC().Format(time.RFC3339))
	if a.ResolvedNS > 0 {
		line("Resolved:  %s", time.Unix(0, a.ResolvedNS).UTC().Format(time.RFC3339))
	}
	if rc := a.RootCause; rc != nil {
		line("")
		line("%s", oneLine(rc.Verdict))
		if rc.Confidence != "none" {
			line("Confidence: %s", rc.Confidence)
			line("")
			line("%-28s %12s %12s %8s", "Service", "Before", "Now", "Share")
			for _, s := range rc.Services {
				line("%-28s %12s %12s %7.0f%%", oneLine(s.Service), rootcause.Dur(s.BaselineMS), rootcause.Dur(s.CurrentMS), 100*s.Share)
			}
		}
	}
	if e.PublicURL != "" {
		line("")
		line("%s", alertURL(e.PublicURL, a))
	}
	return []byte(b.String())
}

func oneLine(s string) string { return strings.Join(strings.Fields(s), " ") }

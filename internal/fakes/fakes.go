// Package fakes provides local stand-ins for the outside systems that alerts
// are sent to. Tests and the demo use them, so no real mail or webhook service
// is ever contacted.
package fakes

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
)

type Mail struct {
	From string
	To   []string
	Data string
}

// SMTP is a minimal mail server on a loopback port that keeps what it receives.
type SMTP struct {
	Addr string
	ln   net.Listener
	mu   sync.Mutex
	got  []Mail
	// OnMail, when set, is called for each message.
	OnMail func(Mail)
}

func NewSMTP(addr string) (*SMTP, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	s := &SMTP{Addr: ln.Addr().String(), ln: ln}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go s.serve(c)
		}
	}()
	return s, nil
}

func (s *SMTP) Close() error { return s.ln.Close() }

func (s *SMTP) Mails() []Mail {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Mail(nil), s.got...)
}

func (s *SMTP) serve(c net.Conn) {
	defer c.Close()
	r := bufio.NewReader(c)
	say := func(l string) { io.WriteString(c, l+"\r\n") }
	say("220 fake ready")
	var m Mail
	for {
		l, err := r.ReadString('\n')
		if err != nil {
			return
		}
		l = strings.TrimRight(l, "\r\n")
		up := strings.ToUpper(l)
		switch {
		case strings.HasPrefix(up, "EHLO"), strings.HasPrefix(up, "HELO"):
			say("250 fake")
		case strings.HasPrefix(up, "MAIL FROM:"):
			m = Mail{From: between(l)}
			say("250 ok")
		case strings.HasPrefix(up, "RCPT TO:"):
			m.To = append(m.To, between(l))
			say("250 ok")
		case up == "DATA":
			say("354 go")
			var b strings.Builder
			for {
				l, err := r.ReadString('\n')
				if err != nil {
					return
				}
				if l == ".\r\n" {
					break
				}
				b.WriteString(strings.TrimPrefix(l, "."))
			}
			m.Data = b.String()
			s.mu.Lock()
			s.got = append(s.got, m)
			s.mu.Unlock()
			if s.OnMail != nil {
				s.OnMail(m)
			}
			say("250 queued")
		case up == "QUIT":
			say("221 bye")
			return
		default:
			say("250 ok")
		}
	}
}

func between(l string) string {
	_, l, _ = strings.Cut(l, "<")
	l, _, _ = strings.Cut(l, ">")
	return l
}

type Hit struct {
	Path   string
	Header http.Header
	Body   []byte
}

// HTTP records requests. While Fail returns true it answers 500.
type HTTP struct {
	*httptest.Server
	Fail func(n int) bool // n counts requests from 1
	mu   sync.Mutex
	n    int
	hits []Hit
}

func NewHTTP() *HTTP {
	h := &HTTP{}
	h.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		h.mu.Lock()
		h.n++
		fail := h.Fail != nil && h.Fail(h.n)
		if !fail {
			h.hits = append(h.hits, Hit{r.URL.Path, r.Header.Clone(), b})
		}
		h.mu.Unlock()
		if fail {
			http.Error(w, "down", http.StatusInternalServerError)
		}
	}))
	return h
}

func (h *HTTP) Hits() []Hit {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]Hit(nil), h.hits...)
}

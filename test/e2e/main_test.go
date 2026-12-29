// Package e2e tests the real binaries: every server and shop service is its
// own operating system process, talking over loopback sockets.
package e2e

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Nishan3411/traceflow/internal/demo"
)

var binDir string

func TestMain(m *testing.M) {
	code, err := func() (int, error) {
		dir, err := os.MkdirTemp("", "traceflow-e2e-")
		if err != nil {
			return 1, err
		}
		defer os.RemoveAll(dir)
		binDir = dir
		out, err := exec.Command("go", "build", "-p", "3", "-o", dir+"/", "../../cmd/traceflow", "../../cmd/shop").CombinedOutput()
		if err != nil {
			return 1, fmt.Errorf("build: %w\n%s", err, out)
		}
		return m.Run(), nil
	}()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
	}
	os.Exit(code)
}

const (
	password  = "correct horse battery"
	ingestKey = "tf_ingest_e2e-test-key-0123456789"
)

type buffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (b *buffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.Write(p)
}

func (b *buffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.String()
}

// newStack starts a server and stops it, checking for a clean exit, at the end.
func newStack(t *testing.T, port int, env ...string) *demo.Stack {
	t.Helper()
	logs := &buffer{}
	s := &demo.Stack{BinDir: binDir, Dir: t.TempDir(), Port: port, Scale: .1, Password: password, Key: ingestKey, Output: logs, Env: env}
	t.Cleanup(func() {
		if err := s.Close(); err != nil {
			t.Errorf("a process did not stop cleanly: %v", err)
		}
		if t.Failed() {
			t.Logf("process output:\n%s", logs)
		}
	})
	if err := s.StartServer(context.Background()); err != nil {
		t.Fatal(err)
	}
	return s
}

func get[T any](t *testing.T, s *demo.Stack, path string) T {
	t.Helper()
	var v T
	if err := s.API("GET", path, nil, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func eventually(t *testing.T, limit time.Duration, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(limit); ; time.Sleep(200 * time.Millisecond) {
		if ok() {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("timed out after %s waiting for %s", limit, what)
		}
	}
}

type event struct {
	Type string
	Data json.RawMessage
}

// listen collects server-sent events until ctx ends.
func listen(ctx context.Context, t *testing.T, s *demo.Stack) func() []event {
	t.Helper()
	req, _ := http.NewRequestWithContext(ctx, "GET", s.URL()+"/api/v1/events", nil)
	resp, err := (&http.Client{Jar: s.Client.Jar}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if ct := resp.Header.Get("Content-Type"); resp.StatusCode != 200 || ct != "text/event-stream" {
		t.Fatalf("events answered %s %s", resp.Status, ct)
	}
	var mu sync.Mutex
	var got []event
	go func() {
		defer resp.Body.Close()
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(nil, 1<<20)
		var e event
		for sc.Scan() {
			switch l := sc.Text(); {
			case strings.HasPrefix(l, "event: "):
				e.Type = l[7:]
			case strings.HasPrefix(l, "data: "):
				e.Data = json.RawMessage(l[6:])
			case l == "" && e.Type != "":
				mu.Lock()
				got = append(got, e)
				mu.Unlock()
				e = event{}
			}
		}
	}()
	return func() []event {
		mu.Lock()
		defer mu.Unlock()
		return append([]event(nil), got...)
	}
}

func post(t *testing.T, url, contentType, key string, body []byte) (int, http.Header, []byte) {
	t.Helper()
	req, _ := http.NewRequest("POST", url, bytes.NewReader(body))
	req.Header.Set("Content-Type", contentType)
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header, b
}

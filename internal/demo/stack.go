package demo

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/http/cookiejar"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
)

// Stack runs a TraceFlow server and the shop as child processes.
type Stack struct {
	BinDir   string // holds the traceflow and shop binaries
	Dir      string // working data
	Port     int    // TraceFlow HTTP; gRPC is +1 and the shop uses +10 to +14
	Scale    float64
	Password string
	Key      string
	Env      []string // extra settings for the server
	Output   io.Writer

	Client *http.Client // signed in to the API
	procs  []*exec.Cmd
	server *exec.Cmd
}

func (s *Stack) URL() string { return fmt.Sprintf("http://127.0.0.1:%d", s.Port) }

func (s *Stack) ShopURL(role string) string {
	for i, r := range Roles {
		if r == role {
			return fmt.Sprintf("http://127.0.0.1:%d", s.Port+10+i)
		}
	}
	panic("unknown role " + role)
}

func (s *Stack) spawn(bin string, env []string, args ...string) (*exec.Cmd, error) {
	c := exec.Command(filepath.Join(s.BinDir, bin), args...)
	c.Env = append([]string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME")}, env...)
	c.Stdout, c.Stderr = s.Output, s.Output
	// Its own process group, so Ctrl-C reaches the launcher alone and the
	// children stop in order.
	c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return c, c.Start()
}

func (s *Stack) StartServer(ctx context.Context) error {
	var err error
	s.server, err = s.spawn("traceflow", append([]string{
		fmt.Sprintf("TRACEFLOW_ADDR=127.0.0.1:%d", s.Port), fmt.Sprintf("TRACEFLOW_GRPC_ADDR=127.0.0.1:%d", s.Port+1),
		"TRACEFLOW_DATA_DIR=" + filepath.Join(s.Dir, "traceflow"), "TRACEFLOW_ADMIN_PASSWORD=" + s.Password, "TRACEFLOW_INGEST_KEY=" + s.Key,
		"TRACEFLOW_HOST_NAME=demo-host", "TRACEFLOW_PUBLIC_URL=" + s.URL(),
	}, s.Env...))
	if err != nil {
		return err
	}
	if err := waitHealthy(ctx, s.URL()); err != nil {
		return err
	}
	jar, _ := cookiejar.New(nil)
	s.Client = &http.Client{Jar: jar, Timeout: 30 * time.Second}
	return s.API("POST", "login", map[string]string{"user": "admin", "password": s.Password}, nil)
}

// StopServer sends SIGTERM and waits, which is how a restart is tested.
func (s *Stack) StopServer() error {
	if s.server == nil {
		return nil
	}
	c := s.server
	s.server = nil
	return stop(c)
}

func (s *Stack) StartShop(ctx context.Context) error {
	for i, role := range Roles {
		env := []string{"OTEL_EXPORTER_OTLP_ENDPOINT=" + s.URL(), "OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer " + s.Key,
			"OTEL_RESOURCE_ATTRIBUTES=host.name=demo-host,deployment.environment.name=demo"}
		args := []string{"-role", role, "-addr", fmt.Sprintf("127.0.0.1:%d", s.Port+10+i), "-data", s.Dir, "-scale", strconv.FormatFloat(s.Scale, 'g', -1, 64)}
		for _, r := range Roles {
			args = append(args, "-peer", r+"="+s.ShopURL(r))
		}
		c, err := s.spawn("shop", env, args...)
		if err != nil {
			return err
		}
		s.procs = append(s.procs, c)
	}
	for _, r := range Roles {
		if err := waitHealthy(ctx, s.ShopURL(r)); err != nil {
			return err
		}
	}
	return nil
}

func waitHealthy(ctx context.Context, base string) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	for {
		req, _ := http.NewRequestWithContext(ctx, "GET", base+"/healthz", nil)
		if resp, err := http.DefaultClient.Do(req); err == nil {
			resp.Body.Close()
			if resp.StatusCode == 200 {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("%s did not become healthy", base)
		case <-time.After(50 * time.Millisecond):
		}
	}
}

func stop(c *exec.Cmd) error {
	c.Process.Signal(syscall.SIGTERM)
	done := make(chan error, 1)
	go func() { done <- c.Wait() }()
	select {
	case err := <-done:
		return err
	case <-time.After(20 * time.Second):
		c.Process.Kill()
		<-done
		return errors.New("process had to be killed")
	}
}

// Close stops the shop first, so that its last telemetry still arrives.
func (s *Stack) Close() error {
	var errs []error
	for _, c := range s.procs {
		errs = append(errs, stop(c))
	}
	s.procs = nil
	return errors.Join(append(errs, s.StopServer())...)
}

// Fault makes card authorisation in the payment service slow.
func (s *Stack) Fault(on bool) error { return s.FaultIn("payment", on) }

// FaultIn switches the fault of payment, inventory or notification.
func (s *Stack) FaultIn(role string, on bool) error {
	v := "0"
	if on {
		v = "1"
	}
	resp, err := http.Post(s.ShopURL(role)+"/fault?on="+v, "", nil)
	if err != nil {
		return err
	}
	return resp.Body.Close()
}

// API calls the TraceFlow API and decodes the answer into out.
func (s *Stack) API(method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, _ := json.Marshal(in)
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, s.URL()+"/api/v1/"+path, body)
	if err != nil {
		return err
	}
	resp, err := s.Client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("%s %s: %s: %s", method, path, resp.Status, b)
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(b, out)
}

// Load sends open-loop traffic: requests start on schedule however slow the
// answers are, as real customers do. It returns when ctx ends and every request
// in flight has finished.
func (s *Stack) Load(ctx context.Context, checkouts, products, pages float64) {
	c := &http.Client{Timeout: 60 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: 64}}
	var wg sync.WaitGroup
	run := func(perSecond float64, f func() (method, path, body string)) {
		defer wg.Done()
		if perSecond <= 0 {
			return
		}
		for {
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Duration(rand.ExpFloat64() / perSecond * 1e9)):
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				m, p, b := f()
				req, _ := http.NewRequest(m, s.ShopURL("gateway")+p, bytes.NewBufferString(b))
				if resp, err := c.Do(req); err == nil {
					io.Copy(io.Discard, resp.Body)
					resp.Body.Close()
				}
			}()
		}
	}
	wg.Add(3)
	go run(checkouts, func() (string, string, string) {
		return "POST", "/checkout", fmt.Sprintf(`{"sku":%d}`, 1+rand.IntN(200))
	})
	go run(products, func() (string, string, string) {
		sku := 1 + rand.IntN(200)
		if rand.Float64() < .01 {
			sku = 9000 + rand.IntN(100) // does not exist: an error to track
		}
		return "GET", fmt.Sprintf("/products/%d", sku), ""
	})
	go run(pages, func() (string, string, string) { return "GET", fmt.Sprintf("/account/orders/%d", 1+rand.IntN(50)), "" })
	wg.Wait()
}

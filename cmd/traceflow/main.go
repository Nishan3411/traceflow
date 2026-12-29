// traceflow is the observability server.
package main

import (
	"bufio"
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/Nishan3411/traceflow/internal/app"
	"github.com/Nishan3411/traceflow/internal/control"
	"github.com/Nishan3411/traceflow/internal/store/sqlite"
)

var version = "dev" // set with -ldflags "-X main.version=..."

const usage = `Usage: traceflow [command]

  serve               run the server (default)
  agent               report CPU and memory of this machine to a TraceFlow server
  user NAME ROLE      create a user or reset a password, read from standard input
  backup DIRECTORY    copy both databases while the server is running
  healthcheck         exit 0 if the local server answers /healthz
  version

Settings are environment variables. See .env.example.
`

func main() {
	cmd := "serve"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	if err := run(cmd); err != nil {
		fmt.Fprintln(os.Stderr, "traceflow:", err)
		os.Exit(1)
	}
}

func run(cmd string) error {
	switch cmd {
	case "help", "-h", "--help":
		fmt.Print(usage)
		return nil
	case "version":
		fmt.Println(version)
		return nil
	}
	c, err := app.FromEnv()
	if err != nil {
		return err
	}
	var level slog.Level
	if err := level.UnmarshalText([]byte(c.LogLevel)); err != nil {
		return fmt.Errorf("TRACEFLOW_LOG_LEVEL: %w", err)
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	switch cmd {
	case "serve":
		return app.Run(ctx, c, version, log, os.Stderr)
	case "agent":
		return app.Agent(ctx, c, log)
	case "healthcheck":
		return healthcheck(c.Addr)
	case "user":
		if len(os.Args) != 4 {
			return fmt.Errorf("usage: traceflow user NAME admin|viewer")
		}
		return setUser(c, os.Args[2], os.Args[3])
	case "backup":
		if len(os.Args) != 3 {
			return fmt.Errorf("usage: traceflow backup DIRECTORY")
		}
		return backup(c, os.Args[2])
	}
	fmt.Fprint(os.Stderr, usage)
	return fmt.Errorf("unknown command %q", cmd)
}

func healthcheck(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	resp, err := (&http.Client{Timeout: 3 * time.Second}).Get("http://" + net.JoinHostPort(host, port) + "/healthz")
	if err != nil {
		return err
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("health check answered %s", resp.Status)
	}
	return nil
}

func setUser(c app.Config, name, role string) error {
	db, err := control.Open(c.ControlPath())
	if err != nil {
		return err
	}
	defer db.Close()
	fmt.Fprint(os.Stderr, "New password (input is visible): ")
	pw, err := bufio.NewReader(os.Stdin).ReadString('\n')
	if err != nil && pw == "" {
		return err
	}
	return db.SetUser(name, strings.TrimRight(pw, "\r\n"), role)
}

// backup uses VACUUM INTO, which reads a consistent snapshot without blocking
// the writer.
func backup(c app.Config, dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	for _, src := range []string{c.ControlPath(), c.TelemetryPath()} {
		if _, err := os.Stat(src); err != nil {
			return err
		}
		dst := filepath.Join(dir, filepath.Base(src))
		if _, err := os.Stat(dst); err == nil {
			return fmt.Errorf("%s already exists", dst)
		}
		if err := func() error {
			var db *sql.DB
			db, err := sqlite.OpenDB(src)
			if err != nil {
				return err
			}
			defer db.Close()
			_, err = db.Exec("VACUUM INTO ?", dst)
			return err
		}(); err != nil {
			return fmt.Errorf("back up %s: %w", src, err)
		}
		if err := os.Chmod(dst, 0o600); err != nil {
			return err
		}
		fmt.Println(dst)
	}
	return nil
}

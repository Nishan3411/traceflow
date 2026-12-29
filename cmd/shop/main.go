// shop runs one service of the demo shop.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/Nishan3411/traceflow/internal/demo"
	traceflow "github.com/Nishan3411/traceflow/sdk/go"
)

func main() {
	c := demo.ShopConfig{Peers: map[string]string{}}
	flag.StringVar(&c.Role, "role", "", "one of "+strings.Join(demo.Roles, ", "))
	flag.StringVar(&c.Addr, "addr", "127.0.0.1:0", "listen address")
	flag.StringVar(&c.DataDir, "data", ".", "directory for the service database")
	flag.Float64Var(&c.Scale, "scale", 1, "multiplier for simulated delays")
	flag.Func("peer", "role=URL of another service, repeatable", func(v string) error {
		role, url, ok := strings.Cut(v, "=")
		if !ok {
			return fmt.Errorf("want role=URL")
		}
		c.Peers[role] = url
		return nil
	})
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	flush, err := traceflow.Start(ctx, c.Role, traceflow.WithVersion("1.4.0"))
	if err == nil {
		err = demo.RunShop(ctx, c)
		end, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		flush(end)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "shop:", err)
		os.Exit(1)
	}
}

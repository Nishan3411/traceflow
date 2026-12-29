package traceflow

import (
	"context"
	"testing"
	"time"
)

// Nothing listens on port 7437. A service must still be able to exit.
func TestStopIsBoundedWhenServerIsDown(t *testing.T) {
	ctx := context.Background()
	stop, err := Start(ctx, "lonely", WithEndpoint("http://127.0.0.1:7437"))
	if err != nil {
		t.Fatal(err)
	}
	sctx, span := Span(ctx, "work")
	Logger().InfoContext(sctx, "hello")
	span.End()
	begin := time.Now()
	err = stop(ctx)
	if d := time.Since(begin); err == nil || d > 7*time.Second {
		t.Errorf("stop returned %v after %s, want an error within the 5 s limit", err, d)
	}
}

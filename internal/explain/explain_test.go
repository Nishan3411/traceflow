package explain

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/anthropics/anthropic-sdk-go/v2/option"

	"github.com/Nishan3411/traceflow/internal/rootcause"
)

func sample() *rootcause.Result {
	return &rootcause.Result{Confidence: "strong", Verdict: "payment is the most likely contributor.", BaselineTraces: 80, CurrentTraces: 30,
		Services:   []rootcause.Contribution{{Service: "payment", Share: .95, CurrentMS: 7500}, {Service: "orders", Share: .05, BaselineMS: 40, CurrentMS: 440}},
		Operations: []rootcause.Contribution{{Service: "payment", Op: "authorize", Kind: "external call", CallsBase: 1, CallsCur: 1}}}
}

func TestLocalNeedsNoKey(t *testing.T) {
	e := New("", "").Explain(context.Background(), sample())
	if e.Source != "local" || !strings.Contains(e.Text, "outside dependency") || !strings.Contains(e.Text, "orders (40 ms to 440 ms, 5%)") {
		t.Fatalf("%+v", e)
	}
}

// The request shape is checked against a local fake. The real API has not been
// called by any test.
func TestClaudeAgainstFake(t *testing.T) {
	reply := func(stop string) string {
		return `{"id":"m","type":"message","role":"assistant","model":"claude-opus-5-6","stop_reason":"` + stop + `","content":[{"type":"thinking","thinking":"","signature":"x"},{"type":"text","text":"Payment is slower."}],"usage":{"input_tokens":1,"output_tokens":1}}`
	}
	stop, status := "end_turn", 200
	var sent map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &sent)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		io.WriteString(w, reply(stop))
	}))
	defer srv.Close()
	e := New("test-key", "", option.WithBaseURL(srv.URL), option.WithMaxRetries(0))
	if got := e.Explain(context.Background(), sample()); got.Source != "claude" || got.Text != "Payment is slower." {
		t.Fatalf("%+v", got)
	}
	if sent["model"] != "claude-opus-5-6" || sent["output_config"].(map[string]any)["effort"] != "low" {
		t.Fatalf("%v", sent)
	}
	stop = "refusal"
	if got := e.Explain(context.Background(), sample()); got.Source != "local" || got.Note == "" {
		t.Fatalf("a refusal must fall back: %+v", got)
	}
	stop, status = "end_turn", 500
	if got := e.Explain(context.Background(), sample()); got.Source != "local" {
		t.Fatalf("an error must fall back: %+v", got)
	}
}

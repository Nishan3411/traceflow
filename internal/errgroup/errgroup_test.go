package errgroup

import (
	"strings"
	"testing"
)

const goStack = `goroutine 34 [running]:
runtime/debug.Stack()
	/usr/local/go/src/runtime/debug/stack.go:26 +0x64
main.(*payments).charge(0x14000112000, {0x1400001e0c0, 0x24})
	/home/ci/build-BUILD/shop/payment.go:LINE +0x1b4
main.(*payments).handle(...)
	/home/ci/build-BUILD/shop/payment.go:40
net/http.HandlerFunc.ServeHTTP(0x0?, {0x1, 0x2}, 0x3)
	/usr/local/go/src/net/http/server.go:2220 +0x38`

const pyStack = `Traceback (most recent call last):
  File "/app/server.py", line 10, in handle
    charge(order)
  File "/app/billing/charge.py", line 55, in charge
    raise ValueError("bad card 4111")
ValueError: bad card 4111`

const javaStack = `java.lang.IllegalStateException: no stock
	at com.shop.Stock.reserve(Stock.java:88)
	at com.shop.Orders.place(Orders.java:21)
	at java.lang.Thread.run(Thread.java:833)`

const jsStack = `TypeError: x is undefined
    at charge (/srv/app/pay.js:10:5)
    at async /srv/app/index.js:3:1
    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)`

func build(id, line string) string {
	return strings.NewReplacer("BUILD", id, "LINE", line).Replace(goStack)
}

func TestStableAcrossBuildsLinesAndMessages(t *testing.T) {
	a := Occurrence{Service: "pay", Type: "*errors.errorString", Message: "card 1 declined", Stack: build("1", "88")}
	b := Occurrence{Service: "pay", Type: "*errors.errorString", Message: "card 2 declined", Stack: build("2", "91")}
	if Fingerprint(a) != Fingerprint(b) {
		t.Fatal("the same code location must share one fingerprint")
	}
	b.Type = "*net.OpError"
	if Fingerprint(a) == Fingerprint(b) {
		t.Fatal("different exception types must not share a fingerprint")
	}
}

func TestParseStacks(t *testing.T) {
	for name, c := range map[string]struct {
		stack string
		first Frame
		n     int
	}{
		"go":     {build("1", "2"), Frame{"main.(*payments).charge", "shop/payment.go"}, 2},
		"python": {pyStack, Frame{"charge", "billing/charge.py"}, 2},
		"java":   {javaStack, Frame{"com.shop.Stock.reserve", "Stock.java"}, 2},
		"node":   {jsStack, Frame{"charge", "app/pay.js"}, 2},
	} {
		if fs := AppFrames(ParseStack(c.stack)); len(fs) != c.n || fs[0] != c.first {
			t.Errorf("%s: %+v", name, fs)
		}
	}
}

func TestMaskMessage(t *testing.T) {
	got := MaskMessage(`order 5519 for bob@x.io from 10.0.0.7:443 id 7f1c2d3e-0000-4000-8000-1234567890ab: "stuck" at 0xc0001`)
	want := `order <n> for <email> from <ip> id <uuid>: <str> at <hex>`
	if got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
	a := Fingerprint(Occurrence{Service: "s", Op: "GET /x", Message: "timeout after 31ms"})
	b := Fingerprint(Occurrence{Service: "s", Op: "GET /x", Message: "timeout after 9ms"})
	c := Fingerprint(Occurrence{Service: "s", Op: "GET /y", Message: "timeout after 9ms"})
	if a != b || a == c {
		t.Fatal("message fallback grouping is wrong")
	}
}

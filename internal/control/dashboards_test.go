package control

import (
	"encoding/json"
	"errors"
	"testing"
)

func TestDashboardsAreKeptAsTheyWere(t *testing.T) {
	d, _ := open(t)
	body := json.RawMessage(`{"panels":[{"kind":"latency","w":6}]}`)
	x, err := d.SaveDashboard(Dashboard{Name: "  Checkout ", Body: body})
	if err != nil || x.ID == 0 || x.Name != "Checkout" {
		t.Fatal(x, err)
	}
	x.Name = "Shop"
	if _, err := d.SaveDashboard(x); err != nil {
		t.Fatal(err)
	}
	if all, err := d.Dashboards(); err != nil || len(all) != 1 || all[0].Name != "Shop" || string(all[0].Body) != string(body) {
		t.Fatal(all, err)
	}
	for _, bad := range []Dashboard{{Name: "", Body: body}, {Name: "x"}, {Name: "x", Body: json.RawMessage(`[1]`)}, {Name: "x", Body: json.RawMessage(`{"a":`)}} {
		if _, err := d.SaveDashboard(bad); !errors.Is(err, ErrInvalid) {
			t.Fatal(string(bad.Body), err)
		}
	}
	if _, err := d.SaveDashboard(Dashboard{ID: 99, Name: "x", Body: body}); err != ErrNotFound {
		t.Fatal(err)
	}
	if err := d.DeleteDashboard(x.ID); err != nil {
		t.Fatal(err)
	}
	if err := d.DeleteDashboard(x.ID); err != ErrNotFound {
		t.Fatal(err)
	}
}

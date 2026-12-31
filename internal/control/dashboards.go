package control

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// Dashboard is a page of panels that the interface defines. The server only
// keeps it: Body is opaque JSON, limited in size and never interpreted here.
type Dashboard struct {
	ID      int64           `json:"id"`
	Name    string          `json:"name"`
	Body    json.RawMessage `json:"body"`
	Updated int64           `json:"updated"`
}

const maxDashboards = 200

func (d *DB) Dashboards() ([]Dashboard, error) {
	rows, err := d.db.Query("SELECT id, name, body, updated FROM dashboards ORDER BY name, id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Dashboard{}
	for rows.Next() {
		var x Dashboard
		var body string
		if err := rows.Scan(&x.ID, &x.Name, &body, &x.Updated); err != nil {
			return nil, err
		}
		x.Body = json.RawMessage(body)
		out = append(out, x)
	}
	return out, rows.Err()
}

// SaveDashboard inserts when the ID is zero and updates otherwise.
func (d *DB) SaveDashboard(x Dashboard) (Dashboard, error) {
	x.Name = strings.TrimSpace(x.Name)
	if x.Name == "" || len(x.Name) > 100 {
		return x, fmt.Errorf("%w: a dashboard needs a name of at most 100 characters", ErrInvalid)
	}
	if len(x.Body) == 0 || x.Body[0] != '{' || !json.Valid(x.Body) {
		return x, fmt.Errorf("%w: body must be a JSON object", ErrInvalid)
	}
	x.Updated = time.Now().Unix()
	if x.ID != 0 {
		return x, d.one(d.db.Exec("UPDATE dashboards SET name=?, body=?, updated=? WHERE id=?", x.Name, string(x.Body), x.Updated, x.ID))
	}
	var n int
	if err := d.db.QueryRow("SELECT count(*) FROM dashboards").Scan(&n); err != nil {
		return x, err
	}
	if n >= maxDashboards {
		return x, fmt.Errorf("%w: there are already %d dashboards", ErrInvalid, n)
	}
	err := d.db.QueryRow("INSERT INTO dashboards(name, body, updated) VALUES (?,?,?) RETURNING id", x.Name, string(x.Body), x.Updated).Scan(&x.ID)
	return x, err
}

func (d *DB) DeleteDashboard(id int64) error {
	return d.one(d.db.Exec("DELETE FROM dashboards WHERE id = ?", id))
}

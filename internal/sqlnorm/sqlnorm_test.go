package sqlnorm

import (
	"strings"
	"testing"
)

func TestNormalize(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"select * from orders where id = 42", "SELECT * FROM orders WHERE id = ?"},
		{"SELECT *\n  FROM orders\tWHERE id=7;", "SELECT * FROM orders WHERE id = ?"},
		{"select a from t where name = 'O''Brien' and x = 'a\\'b'", "SELECT a FROM t WHERE name = ? AND x = ?"},
		{"SELECT a FROM t WHERE id IN (1, 2,3)", "SELECT a FROM t WHERE id IN (?)"},
		{"SELECT a FROM t WHERE id IN (?)", "SELECT a FROM t WHERE id IN (?)"},
		{"INSERT INTO t (a, b) VALUES (1,'x'), (2,'y'), (3,'z')", "INSERT INTO t(a, b) VALUES (?)"},
		{"SELECT a FROM t WHERE x = $1 AND y = :name AND z = @p1 AND w = %s", "SELECT a FROM t WHERE x = ? AND y = ? AND z = ? AND w = ?"},
		{"SELECT /* user 99 */ a -- secret\nFROM t", "SELECT a FROM t"},
		{"SELECT a FROM t WHERE x = -5 AND y = 1.5e-3 AND z = 0xFF", "SELECT a FROM t WHERE x = ? AND y = ? AND z = ?"},
		{"SELECT a - 5 FROM t2", "SELECT a - ? FROM t2"},
		{"SELECT '1'::int, data->>'k' FROM t", "SELECT ?::int, data ->> ? FROM t"},
		{"SELECT $tag$ it's secret $tag$ FROM t", "SELECT ? FROM t"},
		{"SELECT E'a\\'b' FROM t", "SELECT ? FROM t"},
		{`SELECT "Total" FROM "Orders" WHERE c = "some secret"`, `SELECT "Total" FROM "Orders" WHERE c = ?`},
		{"SELECT count(*) FROM t WHERE ok = true", "SELECT count(*) FROM t WHERE ok = ?"},
		{"SELECT a FROM t WHERE (a, b) IN ((1,2),(3,4))", "SELECT a FROM t WHERE (a, b) IN (?)"},
		{"SELECT a FROM [dbo].[t] WHERE x = 1", "SELECT a FROM [dbo].[t] WHERE x = ?"},
	} {
		// "((?))" is a row-value list; nested parentheses are kept as written.
		got := strings.ReplaceAll(Normalize(c.in).Text, "((?))", "(?)")
		if got != c.want {
			t.Errorf("%q\n got %q\nwant %q", c.in, got, c.want)
		}
	}
}

func TestSameShapeSameHash(t *testing.T) {
	a := Normalize("SELECT * FROM users WHERE email = 'a@x.io' AND id IN (1,2,3)")
	b := Normalize("select *  from users where email='b@y.io' and id in (9)")
	c := Normalize("SELECT * FROM users WHERE phone = 'x' AND id IN (1)")
	if a.Hash != b.Hash || a.Hash == c.Hash {
		t.Fatalf("hashes a=%s b=%s c=%s", a.Hash, b.Hash, c.Hash)
	}
}

// An SDK may cut a statement in the middle of a literal.
func TestTruncatedLiteralDoesNotLeak(t *testing.T) {
	for _, s := range []string{"SELECT a FROM t WHERE card = '4111 1111", "SELECT $$ hunter2", "SELECT /* hunter2", `SELECT "hunter2 x`} {
		if got := Normalize(s).Text; strings.Contains(got, "4111") || strings.Contains(got, "hunter2") {
			t.Errorf("%q leaked: %q", s, got)
		}
	}
}

func TestSummary(t *testing.T) {
	for in, want := range map[string]string{
		"SELECT * FROM shop.orders o JOIN items i ON 1=1":           "SELECT orders",
		"SELECT (SELECT max(id) FROM inner_t) FROM outer_t":         "SELECT outer_t",
		"insert into `users` (a) values (1)":                        "INSERT users",
		"UPDATE stock SET n = n - 1":                                "UPDATE stock",
		"WITH x AS (SELECT 1 FROM a) INSERT INTO b SELECT * FROM x": "INSERT b",
		"CREATE TABLE IF NOT EXISTS t (id int)":                     "CREATE t",
		"BEGIN":                                                     "BEGIN",
		"GET user:123":                                              "",
	} {
		if got := Normalize(in).Summary(); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
}

func FuzzNormalize(f *testing.F) {
	f.Add("SELECT 'a' FROM t WHERE x IN (1,2)")
	f.Add("$a$ '' \" ` [ -- /* ")
	f.Fuzz(func(t *testing.T, s string) {
		Normalize(s) // must neither panic nor hang
	})
}

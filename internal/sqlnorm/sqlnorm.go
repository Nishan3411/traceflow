// Package sqlnorm reduces a SQL statement to its shape. Literals are replaced
// by "?", which groups executions of one query and, just as important, keeps
// customer data that was inlined into SQL out of storage.
//
// It is a lexer and not a parser: it has to cope with any dialect, with
// statements truncated by an SDK, and with syntax errors, and never fail.
package sqlnorm

import (
	"hash/fnv"
	"strconv"
	"strings"
)

type Result struct {
	Text      string // normalised statement
	Hash      string // stable identifier of Text
	Operation string // SELECT, INSERT, ...
	Table     string // main table, best effort
}

// Summary is a short low-cardinality label such as "SELECT orders".
func (r Result) Summary() string { return strings.TrimSpace(r.Operation + " " + r.Table) }

type tokKind uint8

const (
	word tokKind = iota
	literal
	punct
)

type token struct {
	kind tokKind
	text string
}

const maxInput = 64 << 10

func Normalize(sql string) Result {
	if len(sql) > maxInput {
		sql = sql[:maxInput]
	}
	toks := collapseLists(lex(sql))
	text := render(toks)
	h := fnv.New64a()
	h.Write([]byte(text))
	r := Result{Text: text, Hash: strconv.FormatUint(h.Sum64(), 16)}
	r.Operation, r.Table = describe(toks)
	return r
}

func isDigit(c byte) bool { return c >= '0' && c <= '9' }

func isWord(c byte) bool {
	return c == '_' || c == '$' || isDigit(c) || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= 0x80
}

// wordLen is the length of the run of word bytes at the start of s.
func wordLen(s string) int {
	n := 0
	for n < len(s) && isWord(s[n]) {
		n++
	}
	return n
}

func lineLen(s string) int {
	if n := strings.IndexByte(s, '\n'); n >= 0 {
		return n + 1
	}
	return len(s)
}

var operators = []string{"<=>", "->>", "#>>", "<>", "!=", "<=", ">=", "||", "->", "#>", "&&", "@>", "<@"}

func lex(s string) []token {
	var out []token
	for i := 0; i < len(s); {
		rest, c := s[i:], s[i]
		n, tok := 1, token{literal, "?"}
		skip := false
		switch {
		case strings.IndexByte(" \t\n\r\f\v", c) >= 0:
			skip = true
		case strings.HasPrefix(rest, "--"),
			// "#" starts a MySQL comment, but #> and #- are Postgres operators.
			c == '#' && !strings.HasPrefix(rest, "#>") && !strings.HasPrefix(rest, "#-"):
			n, skip = lineLen(rest), true
		case strings.HasPrefix(rest, "/*"):
			n, skip = blockComment(rest), true
		case c == '\'':
			n = quoted(rest, c)
		case c == '"' || c == '`':
			// A quoted identifier. MySQL without ANSI_QUOTES also writes
			// strings with double quotes, so anything that does not look like
			// an identifier is treated as data.
			n = quoted(rest, c)
			if identifierLike(strings.Trim(rest[:n], string(c))) {
				tok = token{word, rest[:n]}
			}
		case c == '[' && bracketed(rest) > 0: // T-SQL [dbo]
			n = bracketed(rest)
			tok = token{word, rest[:n]}
		case c == '$':
			if n = dollarQuoted(rest); n == 0 {
				n = 1 + wordLen(rest[1:]) // $1, $name
			}
		case c == '?':
		case strings.HasPrefix(rest, "%s"): // Python DB-API
			n = 2
		case strings.HasPrefix(rest, "::"): // Postgres cast
			n, tok = 2, token{punct, "::"}
		case (c == ':' || c == '@') && len(rest) > 1 && isWord(rest[1]):
			n = 1 + wordLen(rest[1:])
		case isDigit(c) || c == '.' && len(rest) > 1 && isDigit(rest[1]):
			n = number(rest)
		case isWord(c):
			n = wordLen(rest)
			w := rest[:n]
			// E'..', N'..', X'..' and B'..' are prefixed string literals.
			if n == 1 && len(rest) > 1 && rest[1] == '\'' && strings.IndexByte("eEnNxXbB", c) >= 0 {
				n = 1 + quoted(rest[1:], '\'')
			} else if !strings.EqualFold(w, "true") && !strings.EqualFold(w, "false") {
				tok = token{word, w}
			}
		default:
			for _, op := range operators {
				if strings.HasPrefix(rest, op) {
					n = len(op)
					break
				}
			}
			tok = token{punct, rest[:n]}
		}
		if !skip {
			out = append(out, tok)
		}
		i += n
	}
	return foldSigns(out)
}

// foldSigns drops a unary minus or plus: "= -5" and "= 5" are the same query.
func foldSigns(in []token) []token {
	out := in[:0]
	for _, t := range in {
		if n := len(out); t.kind == literal && n > 0 && out[n-1].kind == punct && (out[n-1].text == "-" || out[n-1].text == "+") {
			unary := n == 1
			if !unary {
				q := out[n-2]
				unary = q.kind == punct && q.text != ")" || q.kind == word && keywords[strings.ToUpper(q.text)]
			}
			if unary {
				out = out[:n-1]
			}
		}
		out = append(out, t)
	}
	return out
}

func blockComment(s string) int {
	depth := 0
	for i := 0; i < len(s); i++ {
		if strings.HasPrefix(s[i:], "/*") {
			depth++
			i++
		} else if strings.HasPrefix(s[i:], "*/") {
			i++
			if depth--; depth == 0 {
				return i + 1
			}
		}
	}
	return len(s)
}

// quoted returns the length of a quoted run, honouring doubled quotes and
// backslash escapes. An unterminated string (a truncated statement) runs to
// the end, so its content can never leak.
func quoted(s string, q byte) int {
	for i := 1; i < len(s); i++ {
		switch {
		case s[i] == '\\' && q != '`':
			i++
		case s[i] == q && i+1 < len(s) && s[i+1] == q:
			i++
		case s[i] == q:
			return i + 1
		}
	}
	return len(s)
}

func bracketed(s string) int {
	if n := strings.IndexByte(s, ']'); n > 1 && identifierLike(s[1:n]) {
		return n + 1
	}
	return 0
}

func dollarQuoted(s string) int {
	n := 1
	for n < len(s) && s[n] != '$' && isWord(s[n]) {
		n++
	}
	if n >= len(s) || s[n] != '$' || n > 1 && isDigit(s[1]) {
		return 0
	}
	tag := s[:n+1]
	if end := strings.Index(s[len(tag):], tag); end >= 0 {
		return end + 2*len(tag)
	}
	return len(s)
}

func number(s string) int {
	n := 0
	for n < len(s) {
		exp := n > 0 && (s[n] == '+' || s[n] == '-') && (s[n-1] == 'e' || s[n-1] == 'E') && !strings.HasPrefix(s, "0x")
		if !isWord(s[n]) && s[n] != '.' && !exp {
			break
		}
		n++
	}
	return n
}

func identifierLike(s string) bool {
	if s == "" || len(s) > 64 || isDigit(s[0]) {
		return false
	}
	return strings.IndexFunc(s, func(r rune) bool { return r < 0x80 && !isWord(byte(r)) && r != '.' }) < 0
}

// collapseLists rewrites "(?, ?, ?)" to "(?)" and "(?), (?)" to "(?)", so an IN
// list or multi-row INSERT has one shape however many elements it carries.
func collapseLists(in []token) []token {
	out := make([]token, 0, len(in))
	for _, t := range in {
		out = append(out, t)
		if t.text != ")" || t.kind != punct {
			continue
		}
		if open := literalList(out); open >= 0 {
			out = append(out[:open+1], token{literal, "?"}, token{punct, ")"})
		}
		if n := len(out); n >= 7 && isUnit(out[n-3:]) && out[n-4].text == "," && isUnit(out[n-7:n-4]) {
			out = out[:n-4]
		}
	}
	return out
}

func isUnit(t []token) bool {
	return t[0].text == "(" && t[1].kind == literal && t[2].text == ")"
}

// literalList returns the index of the "(" when toks ends in "(?, ?, ... ?)",
// or -1.
func literalList(toks []token) int {
	i, n := len(toks)-2, 0
	for ; i >= 0; i-- {
		if n%2 == 0 && toks[i].kind == literal || n%2 == 1 && toks[i].text == "," {
			n++
			continue
		}
		break
	}
	if i >= 0 && n%2 == 1 && toks[i].text == "(" {
		return i
	}
	return -1
}

func render(toks []token) string {
	var b strings.Builder
	for i, t := range toks {
		text := t.text
		if up := strings.ToUpper(text); t.kind == word && keywords[up] {
			text = up
		}
		if i > 0 && spaced(toks[i-1], t) {
			b.WriteByte(' ')
		}
		b.WriteString(text)
	}
	return strings.TrimRight(b.String(), "; ")
}

func spaced(prev, cur token) bool {
	if prev.text == "(" || prev.text == "." || prev.text == "::" {
		return false
	}
	switch cur.text {
	case ",", ")", ".", ";", "::":
		return false
	case "(":
		return prev.kind != word || keywords[strings.ToUpper(prev.text)]
	}
	return true
}

func describe(toks []token) (op, table string) {
	verb := map[string]bool{"INSERT": true, "UPDATE": true, "DELETE": true, "SELECT": true, "REPLACE": true, "MERGE": true}
	depth := 0
	for i, t := range toks {
		switch up := strings.ToUpper(t.text); {
		case t.text == "(":
			depth++
		case t.text == ")":
			depth--
		case t.kind != word || depth > 0: // inside a CTE body or subquery
		case op == "" || op == "WITH" && verb[up]: // name the statement, not the CTE
			if op = up; !keywords[op] {
				return "", ""
			}
			if up == "UPDATE" {
				table = tableAfter(toks[i+1:])
			}
		case table == "" && op != "WITH" && (up == "FROM" || up == "INTO" || up == "TABLE"):
			table = tableAfter(toks[i+1:])
		}
	}
	return op, table
}

func tableAfter(toks []token) string {
	for len(toks) > 0 && toks[0].kind == word && keywords[strings.ToUpper(toks[0].text)] {
		toks = toks[1:] // IF NOT EXISTS, ONLY
	}
	if len(toks) == 0 || toks[0].kind != word {
		return ""
	}
	name := toks[0].text
	for len(toks) > 2 && toks[1].text == "." && toks[2].kind == word { // schema.table
		name, toks = toks[2].text, toks[2:]
	}
	return strings.Trim(name, "\"`[]")
}

var keywords = func() map[string]bool {
	m := map[string]bool{}
	for _, k := range strings.Fields(`SELECT INSERT UPDATE DELETE REPLACE MERGE UPSERT WITH RECURSIVE FROM INTO VALUES
		SET WHERE AND OR NOT NULL IS IN LIKE ILIKE BETWEEN EXISTS AS ON USING JOIN INNER LEFT RIGHT FULL OUTER CROSS
		GROUP BY ORDER HAVING LIMIT OFFSET FETCH UNION ALL DISTINCT CASE WHEN THEN ELSE END ASC DESC RETURNING
		CREATE ALTER DROP TABLE INDEX VIEW IF BEGIN COMMIT ROLLBACK SAVEPOINT RELEASE TRUNCATE EXPLAIN ANALYZE
		PRAGMA CONFLICT DO NOTHING IGNORE ONLY FOR SHARE NOWAIT SKIP LOCKED INTERVAL ANY SOME CALL EXEC EXECUTE`) {
		m[k] = true
	}
	return m
}()

// Package webui serves the exported dashboard from the binary.
package webui

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"io/fs"
	"net/http"
	"path"
	"regexp"
	"strings"
	"time"
)

//go:embed all:dist
var embedded embed.FS

var inlineScript = regexp.MustCompile(`(?s)<script(?:\s[^>]*)?>(.*?)</script>`)

const basePolicy = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; " +
	"font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; script-src 'self'"

// Handler serves pages and assets. The static export contains inline scripts,
// so instead of allowing 'unsafe-inline' each page is served with the hashes of
// exactly the scripts it was built with.
func Handler() http.Handler {
	root, err := fs.Sub(embedded, "dist")
	if err != nil {
		panic(err)
	}
	policies := map[string]string{}
	fs.WalkDir(root, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".html") {
			return err
		}
		b, _ := fs.ReadFile(root, p)
		pol := basePolicy
		seen := map[string]bool{}
		for _, m := range inlineScript.FindAllSubmatch(b, -1) {
			if len(m[1]) == 0 {
				continue
			}
			sum := sha256.Sum256(m[1])
			h := " 'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
			if !seen[h] {
				seen[h] = true
				pol += h
			}
		}
		policies[p] = pol
		return nil
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		code := http.StatusOK
		if name == "" || strings.HasSuffix(r.URL.Path, "/") {
			name = path.Join(name, "index.html")
		}
		b, err := fs.ReadFile(root, name)
		if err != nil {
			if _, err := fs.Stat(root, path.Join(name, "index.html")); err == nil {
				http.Redirect(w, r, "/"+name+"/", http.StatusMovedPermanently)
				return
			}
			code, name = http.StatusNotFound, "404.html"
			if b, err = fs.ReadFile(root, name); err != nil {
				name = "placeholder.html"
				b, _ = fs.ReadFile(root, name)
			}
		}
		if p, ok := policies[name]; ok {
			w.Header().Set("Content-Security-Policy", p)
			w.Header().Set("Cache-Control", "no-cache")
		} else if strings.HasPrefix(name, "_next/static/") { // content-hashed names
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		if code != http.StatusOK {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(code)
			w.Write(b)
			return
		}
		http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(b))
	})
}

// Package errgroup gives errors a stable fingerprint, so a thousand
// occurrences of one bug appear as one group.
package errgroup

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"slices"
	"strings"
)

type Occurrence struct {
	Service string
	Op      string
	Type    string
	Message string
	Stack   string
}

type Frame struct {
	Func string
	File string
}

// Frames kept in the fingerprint. Few enough that two callers of one broken
// helper usually group together, enough to separate different bugs.
const maxFrames = 5

// Fingerprint groups by service, exception type and code location. Line
// numbers are left out, so a group survives an unrelated edit to the file, and
// so is the message whenever there is a stack, because messages embed IDs.
// Without a stack the masked message and the operation stand in.
func Fingerprint(o Occurrence) string {
	h := sha256.New()
	add := func(s string) { h.Write([]byte(s)); h.Write([]byte{0}) }
	add(o.Service)
	add(o.Type)
	if frames := AppFrames(ParseStack(o.Stack)); len(frames) > 0 {
		for _, f := range frames[:min(len(frames), maxFrames)] {
			add(f.Func)
			add(f.File)
		}
	} else {
		add(o.Op)
		add(MaskMessage(o.Message))
	}
	return hex.EncodeToString(h.Sum(nil)[:8])
}

var maskers = []struct {
	re  *regexp.Regexp
	rep string
}{
	{regexp.MustCompile(`[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}`), "<uuid>"},
	{regexp.MustCompile(`[\w.+-]+@[\w-]+\.[\w.-]+`), "<email>"},
	{regexp.MustCompile(`\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b`), "<ip>"},
	{regexp.MustCompile(`"[^"]*"|'[^']*'`), "<str>"},
	{regexp.MustCompile(`\b0x[0-9a-fA-F]+\b`), "<hex>"},
	{regexp.MustCompile(`\b[0-9a-fA-F]*\d[0-9a-fA-F]{7,}\b`), "<hex>"},
	{regexp.MustCompile(`\d+(\.\d+)?`), "<n>"},
}

// MaskMessage replaces the variable parts of an error message.
func MaskMessage(s string) string {
	if len(s) > 1000 {
		s = s[:1000]
	}
	for _, m := range maskers {
		s = m.re.ReplaceAllString(s, m.rep)
	}
	return strings.Join(strings.Fields(s), " ")
}

var (
	goFile   = regexp.MustCompile(`^\s+(\S+\.go):\d+`)
	goFunc   = regexp.MustCompile(`^([\w./\-%*()\[\]]+)\(.*\)$`)
	pyFrame  = regexp.MustCompile(`^\s*File "([^"]+)", line \d+, in (.+)$`)
	jvmFrame = regexp.MustCompile(`^\s*at ([\w.$<>/]+)\(([^:)]*)(?::\d+)?\)`)
	jsFrame  = regexp.MustCompile(`^\s*at (?:async )?(?:(.+?) \()?((?:node:)?[^():]+):\d+:\d+\)?$`)
)

// ParseStack understands Go, Python, JVM and Node stack traces, and returns
// frames innermost first. Unrecognised lines are ignored.
func ParseStack(stack string) []Frame {
	if len(stack) > 64<<10 {
		stack = stack[:64<<10]
	}
	var out []Frame
	var pendingGo string // Go prints the function and its file on two lines
	python := false
	for _, line := range strings.Split(stack, "\n") {
		line = strings.TrimRight(line, "\r")
		if m := pyFrame.FindStringSubmatch(line); m != nil {
			python = true
			out = append(out, Frame{Func: m[2], File: shortPath(m[1])})
		} else if m := goFile.FindStringSubmatch(line); m != nil {
			if pendingGo != "" {
				out = append(out, Frame{Func: pendingGo, File: shortPath(m[1])})
			}
			pendingGo = ""
		} else if m := jsFrame.FindStringSubmatch(line); m != nil {
			out = append(out, Frame{Func: m[1], File: shortPath(m[2])})
		} else if m := jvmFrame.FindStringSubmatch(line); m != nil {
			out = append(out, Frame{Func: m[1], File: m[2]})
		} else if m := goFunc.FindStringSubmatch(line); m != nil {
			pendingGo = m[1]
		}
	}
	if python { // Python prints the innermost frame last
		slices.Reverse(out)
	}
	return out
}

// shortPath keeps the last two elements, so that a different build directory
// or container path does not split a group.
func shortPath(p string) string {
	parts := strings.Split(strings.ReplaceAll(p, "\\", "/"), "/")
	return strings.Join(parts[max(0, len(parts)-2):], "/")
}

var libraryFuncs = []string{
	"runtime.", "runtime/", "panic", "net/http.", "database/sql.", "testing.", "go.opentelemetry.io/",
	"github.com/Nishan3411/traceflow/sdk/", "java.", "javax.", "sun.", "jdk.",
	"org.springframework.", "org.apache.", "io.opentelemetry.", "process.",
}

// AppFrames drops runtime, framework and instrumentation frames. If nothing is
// left, the original frames are used.
func AppFrames(fs []Frame) []Frame {
	var out []Frame
	for _, f := range fs {
		lib := strings.HasPrefix(f.File, "node:")
		for _, p := range libraryFuncs {
			lib = lib || strings.HasPrefix(f.Func, p)
		}
		if !lib {
			out = append(out, f)
		}
	}
	if len(out) == 0 {
		return fs
	}
	return out
}

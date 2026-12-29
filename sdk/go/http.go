package traceflow

import (
	"fmt"
	"net/http"
	"net/url"
	"runtime/debug"
	"strconv"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// Middleware traces every request. It continues the caller's trace, names the
// span after the matched http.ServeMux pattern so that IDs in the path do not
// create new endpoints, and records a panic with its stack before letting it
// continue.
func Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := otel.GetTextMapPropagator().Extract(r.Context(), propagation.HeaderCarrier(r.Header))
		ctx, span := tracer().Start(ctx, r.Method, trace.WithSpanKind(trace.SpanKindServer), trace.WithAttributes(
			attribute.String("http.request.method", r.Method),
			attribute.String("url.path", r.URL.Path),
			attribute.String("user_agent.original", r.UserAgent()),
		))
		sw := &statusWriter{ResponseWriter: w, code: http.StatusOK}
		r = r.WithContext(ctx)
		finish := func() {
			if _, route, ok := cutPattern(r.Pattern); ok { // set by ServeMux on this request
				span.SetName(r.Method + " " + route)
				span.SetAttributes(attribute.String("http.route", route))
			}
			span.SetAttributes(attribute.Int("http.response.status_code", sw.code))
			if sw.code >= 500 {
				span.SetAttributes(attribute.String("error.type", strconv.Itoa(sw.code)))
				// Keep the message of an error the handler already captured.
				if s, ok := span.(sdktrace.ReadOnlySpan); !ok || s.Status().Code != codes.Error {
					span.SetStatus(codes.Error, http.StatusText(sw.code))
				}
			}
			// Not deferred directly: End would then record the panic again.
			span.End()
		}
		defer func() {
			if p := recover(); p != nil {
				if p != http.ErrAbortHandler {
					if err, ok := p.(error); ok {
						record(span, err, rootType(err), debug.Stack())
					} else {
						record(span, fmt.Errorf("%v", p), "panic", debug.Stack())
					}
				}
				sw.code = http.StatusInternalServerError
				finish()
				panic(p)
			}
			finish()
		}()
		next.ServeHTTP(sw, r)
	})
}

// cutPattern splits "GET example.com/orders/{id}" into method and route.
func cutPattern(p string) (method, route string, ok bool) {
	for i := range len(p) {
		if p[i] == '/' {
			for j := range i {
				if p[j] == ' ' {
					method = p[:j]
				}
			}
			return method, p[i:], true
		}
	}
	return "", "", false
}

type statusWriter struct {
	http.ResponseWriter
	code  int
	wrote bool
}

func (w *statusWriter) WriteHeader(code int) {
	if !w.wrote && code >= 200 { // 1xx responses are not final
		w.code, w.wrote = code, true
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	w.wrote = true
	return w.ResponseWriter.Write(b)
}

func (w *statusWriter) Flush() { http.NewResponseController(w.ResponseWriter).Flush() }

// Unwrap lets http.ResponseController reach the original writer.
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Client returns a copy of c whose requests are traced and carry the trace
// context to the next service. A nil c means a plain client.
func Client(c *http.Client) *http.Client {
	out := http.Client{}
	if c != nil {
		out = *c
	}
	out.Transport = Transport(out.Transport)
	return &out
}

// Transport wraps a round tripper; nil means http.DefaultTransport.
func Transport(rt http.RoundTripper) http.RoundTripper {
	if rt == nil {
		rt = http.DefaultTransport
	}
	return transport{rt}
}

type transport struct{ next http.RoundTripper }

func (t transport) RoundTrip(r *http.Request) (*http.Response, error) {
	attrs := []attribute.KeyValue{
		attribute.String("http.request.method", r.Method),
		attribute.String("server.address", r.URL.Hostname()),
		attribute.String("url.full", (&url.URL{Scheme: r.URL.Scheme, Host: r.URL.Host, Path: r.URL.Path}).String()), // no query, no credentials
	}
	if p, err := strconv.Atoi(r.URL.Port()); err == nil {
		attrs = append(attrs, attribute.Int("server.port", p))
	}
	ctx, span := tracer().Start(r.Context(), r.Method+" "+r.URL.Path, trace.WithSpanKind(trace.SpanKindClient), trace.WithAttributes(attrs...))
	defer span.End()
	r = r.Clone(ctx) // a RoundTripper must not modify the caller's request
	otel.GetTextMapPropagator().Inject(ctx, propagation.HeaderCarrier(r.Header))
	resp, err := t.next.RoundTrip(r)
	if err != nil {
		span.SetAttributes(attribute.String("error.type", fmt.Sprintf("%T", err)))
		span.SetStatus(codes.Error, err.Error())
		return nil, err
	}
	span.SetAttributes(attribute.Int("http.response.status_code", resp.StatusCode))
	if resp.StatusCode >= 400 {
		span.SetAttributes(attribute.String("error.type", strconv.Itoa(resp.StatusCode)))
		span.SetStatus(codes.Error, resp.Status)
	}
	return resp, nil
}

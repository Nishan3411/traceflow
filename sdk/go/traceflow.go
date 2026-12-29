// Package traceflow is a thin layer over the OpenTelemetry Go SDK. One call
// sets up traces, metrics and logs; the rest are helpers for the four things
// nearly every service needs: HTTP in, HTTP out, database queries and errors.
//
//	stop, err := traceflow.Start(ctx, "orders")
//	defer stop(context.Background())
//	http.ListenAndServe(addr, traceflow.Middleware(mux))
//
// Everything it emits is standard OTLP, so a service can be pointed at another
// backend by changing OTEL_EXPORTER_OTLP_ENDPOINT and nothing else.
package traceflow

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"runtime"
	"runtime/debug"
	"time"

	"github.com/shirou/gopsutil/v4/process"
	"go.opentelemetry.io/contrib/bridges/otelslog"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/log/global"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/propagation"
	sdklog "go.opentelemetry.io/otel/sdk/log"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

const scope = "github.com/Nishan3411/traceflow/sdk/go"

type options struct {
	endpoint, key, version string
	attrs                  []attribute.KeyValue
	flush, metrics         time.Duration
}

type Option func(*options)

// WithEndpoint sets the server URL, such as http://127.0.0.1:7400. Without it
// the standard OTEL_EXPORTER_OTLP_* variables apply.
func WithEndpoint(url string) Option { return func(o *options) { o.endpoint = url } }

// WithKey sets the TraceFlow ingest key.
func WithKey(key string) Option { return func(o *options) { o.key = key } }

// WithVersion records the service version.
func WithVersion(v string) Option { return func(o *options) { o.version = v } }

// WithAttributes adds resource attributes, such as the deployment environment.
func WithAttributes(kv ...attribute.KeyValue) Option {
	return func(o *options) { o.attrs = append(o.attrs, kv...) }
}

// WithIntervals sets how often spans and logs, and metrics, are exported.
func WithIntervals(flush, metrics time.Duration) Option {
	return func(o *options) { o.flush, o.metrics = flush, metrics }
}

// stopTimeout limits the final flush when the caller sets no deadline.
const stopTimeout = 5 * time.Second

// Start configures the global OpenTelemetry providers. The returned function
// flushes what is buffered; call it before the process exits. It gives up after
// five seconds, or at the deadline of its context. An unreachable
// server never blocks or fails the application: exports retry in the background
// and are eventually dropped.
func Start(ctx context.Context, service string, opts ...Option) (stop func(context.Context) error, err error) {
	o := options{flush: time.Second, metrics: 5 * time.Second}
	for _, f := range opts {
		f(&o)
	}
	attrs := append([]attribute.KeyValue{attribute.String("service.name", service)}, o.attrs...)
	if o.version != "" {
		attrs = append(attrs, attribute.String("service.version", o.version))
	}
	// WithFromEnv comes last, so OTEL_RESOURCE_ATTRIBUTES can override.
	res, err := resource.New(ctx, resource.WithHost(), resource.WithProcessPID(), resource.WithProcessRuntimeName(),
		resource.WithProcessRuntimeVersion(), resource.WithTelemetrySDK(), resource.WithAttributes(attrs...), resource.WithFromEnv())
	if err != nil && !errors.Is(err, resource.ErrPartialResource) {
		return nil, err
	}

	var to []otlptracehttp.Option
	var mo []otlpmetrichttp.Option
	var lo []otlploghttp.Option
	if o.endpoint != "" {
		to = append(to, otlptracehttp.WithEndpointURL(o.endpoint+"/v1/traces"))
		mo = append(mo, otlpmetrichttp.WithEndpointURL(o.endpoint+"/v1/metrics"))
		lo = append(lo, otlploghttp.WithEndpointURL(o.endpoint+"/v1/logs"))
	}
	if o.key != "" {
		h := map[string]string{"Authorization": "Bearer " + o.key}
		to, mo, lo = append(to, otlptracehttp.WithHeaders(h)), append(mo, otlpmetrichttp.WithHeaders(h)), append(lo, otlploghttp.WithHeaders(h))
	}
	te, err := otlptracehttp.New(ctx, to...)
	if err != nil {
		return nil, err
	}
	me, err := otlpmetrichttp.New(ctx, mo...)
	if err != nil {
		return nil, err
	}
	le, err := otlploghttp.New(ctx, lo...)
	if err != nil {
		return nil, err
	}
	tp := sdktrace.NewTracerProvider(sdktrace.WithResource(res), sdktrace.WithBatcher(te, sdktrace.WithBatchTimeout(o.flush)))
	mp := sdkmetric.NewMeterProvider(sdkmetric.WithResource(res), sdkmetric.WithReader(sdkmetric.NewPeriodicReader(me, sdkmetric.WithInterval(o.metrics))))
	lp := sdklog.NewLoggerProvider(sdklog.WithResource(res), sdklog.WithProcessor(sdklog.NewBatchProcessor(le, sdklog.WithExportInterval(o.flush))))
	otel.SetTracerProvider(tp)
	otel.SetMeterProvider(mp)
	global.SetLoggerProvider(lp)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(propagation.TraceContext{}, propagation.Baggage{}))
	if err := processMetrics(mp.Meter(scope)); err != nil {
		return nil, err
	}
	return func(ctx context.Context) error {
		if _, ok := ctx.Deadline(); !ok {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, stopTimeout)
			defer cancel()
		}
		// In parallel, so that one slow flush does not use up the time of all.
		errs := make(chan error, 3)
		for _, f := range []func(context.Context) error{tp.Shutdown, mp.Shutdown, lp.Shutdown} {
			go func() { errs <- f(ctx) }()
		}
		return errors.Join(<-errs, <-errs, <-errs)
	}, nil
}

func processMetrics(m metric.Meter) error {
	p, err := process.NewProcess(int32(os.Getpid()))
	if err != nil {
		return err
	}
	p.Percent(0) // the first call sets the reference point
	cpu, err1 := m.Float64ObservableGauge("process.cpu.utilization", metric.WithUnit("1"), metric.WithDescription("Share of all cores used by this process"))
	mem, err2 := m.Int64ObservableGauge("process.memory.usage", metric.WithUnit("By"), metric.WithDescription("Resident memory"))
	gor, err3 := m.Int64ObservableGauge("go.goroutine.count", metric.WithUnit("{goroutine}"))
	if err := errors.Join(err1, err2, err3); err != nil {
		return err
	}
	_, err = m.RegisterCallback(func(_ context.Context, ob metric.Observer) error {
		if v, err := p.Percent(0); err == nil {
			ob.ObserveFloat64(cpu, v/100/float64(runtime.NumCPU()))
		}
		if v, err := p.MemoryInfo(); err == nil {
			ob.ObserveInt64(mem, int64(v.RSS))
		}
		ob.ObserveInt64(gor, int64(runtime.NumGoroutine()))
		return nil
	}, cpu, mem, gor)
	return err
}

func tracer() trace.Tracer { return otel.Tracer(scope) }

// Span starts a span around a piece of work: ctx, span := Span(ctx, "price
// cart"); defer span.End().
func Span(ctx context.Context, name string, kv ...attribute.KeyValue) (context.Context, trace.Span) {
	return tracer().Start(ctx, name, trace.WithAttributes(kv...))
}

// Logger returns a structured logger whose records carry the active trace, as
// long as they are written with the ...Context methods.
func Logger() *slog.Logger { return otelslog.NewLogger(scope) }

// CaptureError records err with a stack trace on the current span and marks
// the span failed. It returns err, so it can wrap a return value.
func CaptureError(ctx context.Context, err error) error {
	if err != nil {
		record(trace.SpanFromContext(ctx), err, rootType(err), debug.Stack())
	}
	return err
}

// rootType names the innermost error. The wrappers made by fmt.Errorf all have
// one type, which would say nothing.
func rootType(err error) string {
	for u := errors.Unwrap(err); u != nil; u = errors.Unwrap(u) {
		err = u
	}
	return fmt.Sprintf("%T", err)
}

func record(span trace.Span, err error, typ string, stack []byte) {
	span.AddEvent("exception", trace.WithAttributes(
		attribute.String("exception.type", typ),
		attribute.String("exception.message", err.Error()),
		attribute.String("exception.stacktrace", string(stack)),
	))
	span.SetStatus(codes.Error, err.Error())
}

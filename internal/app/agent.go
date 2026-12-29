package app

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	colmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	common "go.opentelemetry.io/proto/otlp/common/v1"
	metricspb "go.opentelemetry.io/proto/otlp/metrics/v1"
	respb "go.opentelemetry.io/proto/otlp/resource/v1"
	"google.golang.org/protobuf/proto"

	"github.com/Nishan3411/traceflow/internal/hostmon"
	"github.com/Nishan3411/traceflow/internal/model"
	"github.com/Nishan3411/traceflow/internal/otlp"
)

// Agent samples this machine and exports over OTLP/HTTP. It reads the standard
// OpenTelemetry endpoint variable, so it can feed any OTLP backend.
func Agent(ctx context.Context, c Config, log *slog.Logger) error {
	endpoint := strings.TrimRight(os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT"), "/")
	if endpoint == "" {
		return errors.New("OTEL_EXPORTER_OTLP_ENDPOINT is required, for example http://10.0.0.5:7400")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	hostmon.New("traceflow-agent", c.HostName).Run(ctx, c.HostInterval, func(p []*model.MetricPoint) {
		if err := export(ctx, client, endpoint+"/v1/metrics", c.IngestKey, encode(p)); err != nil && ctx.Err() == nil {
			log.Warn("export failed", "error", err)
		}
	})
	return nil
}

func encode(ps []*model.MetricPoint) *colmetrics.ExportMetricsServiceRequest {
	attr := func(k, v string) *common.KeyValue {
		return &common.KeyValue{Key: k, Value: &common.AnyValue{Value: &common.AnyValue_StringValue{StringValue: v}}}
	}
	var ms []*metricspb.Metric
	for _, p := range ps {
		ms = append(ms, &metricspb.Metric{Name: p.Name, Unit: p.Unit, Data: &metricspb.Metric_Gauge{Gauge: &metricspb.Gauge{DataPoints: []*metricspb.NumberDataPoint{
			{TimeUnixNano: uint64(p.TimeNS), Value: &metricspb.NumberDataPoint_AsDouble{AsDouble: p.Value}}}}}})
	}
	return &colmetrics.ExportMetricsServiceRequest{ResourceMetrics: []*metricspb.ResourceMetrics{{
		Resource:     &respb.Resource{Attributes: []*common.KeyValue{attr("service.name", ps[0].Service), attr("host.name", ps[0].Host)}},
		ScopeMetrics: []*metricspb.ScopeMetrics{{Metrics: ms}},
	}}}
}

func export(ctx context.Context, client *http.Client, url, key string, m proto.Message) error {
	body, err := proto.Marshal(m)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", otlp.ContentProtobuf)
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, resp.Body)
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("server answered %s", resp.Status)
	}
	return nil
}

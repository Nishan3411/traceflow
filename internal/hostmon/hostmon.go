// Package hostmon samples CPU and memory of the machine and of this process.
// Metric names follow the OpenTelemetry system and process conventions.
package hostmon

import (
	"context"
	"os"
	"runtime"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/mem"
	"github.com/shirou/gopsutil/v4/process"

	"github.com/Nishan3411/traceflow/internal/model"
)

type Sampler struct {
	Service, Host string
	proc          *process.Process
}

func New(service, host string) *Sampler {
	s := &Sampler{Service: service, Host: host}
	s.proc, _ = process.NewProcess(int32(os.Getpid()))
	cpu.Percent(0, false) // the first call only sets the reference point
	if s.proc != nil {
		s.proc.Percent(0)
	}
	return s
}

// Sample returns utilisation as a fraction from 0 to 1. Process CPU is divided
// by the number of cores, so it is comparable with the system figure.
func (s *Sampler) Sample(now time.Time) []*model.MetricPoint {
	var out []*model.MetricPoint
	add := func(name, unit string, v float64) {
		out = append(out, &model.MetricPoint{Name: name, Unit: unit, Type: model.MetricGauge, Service: s.Service, Host: s.Host, TimeNS: now.UnixNano(), Value: v})
	}
	if p, err := cpu.Percent(0, false); err == nil && len(p) == 1 {
		add("system.cpu.utilization", "1", p[0]/100)
	}
	if m, err := mem.VirtualMemory(); err == nil {
		add("system.memory.utilization", "1", m.UsedPercent/100)
		add("system.memory.usage", "By", float64(m.Used))
	}
	if s.proc != nil {
		if p, err := s.proc.Percent(0); err == nil {
			add("process.cpu.utilization", "1", p/100/float64(runtime.NumCPU()))
		}
		if m, err := s.proc.MemoryInfo(); err == nil {
			add("process.memory.usage", "By", float64(m.RSS))
		}
	}
	return out
}

// Run samples until ctx ends.
func (s *Sampler) Run(ctx context.Context, every time.Duration, emit func([]*model.MetricPoint)) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			emit(s.Sample(now))
		}
	}
}

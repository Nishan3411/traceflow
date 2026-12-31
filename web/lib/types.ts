export type Point = { t: number; count: number; rate: number; error_rate: number; p50: number; p95: number; p99: number; exemplar?: string }
export type Red = { service: string; op?: string; count: number; rate: number; errors: number; error_rate: number; p50: number; p95: number; p99: number; max: number; exemplar?: string; spark?: Point[] }
export type MapNode = Red & { kind: 'service' | 'database' | 'external' }
export type MapEdge = Red & { target: string; protocol: string }
export type Range = { from: number; to: number; step: number }
export type TraceSummary = { trace_id: string; start_ns: number; duration_ns: number; root_service: string; root_op: string; spans: number; errors: number; services: string[]; complete: boolean }
export type Contribution = { service: string; op?: string; kind?: string; baseline_ms: number; current_ms: number; delta_ms: number; share: number; separation: number; calls_baseline: number; calls_current: number; error_rate_baseline: number; error_rate_current: number; evidence?: string[] }
export type RootCause = { service: string; op: string; current: { from_ns: number; to_ns: number }; baseline: { from_ns: number; to_ns: number }; baseline_traces: number; current_traces: number; baseline_mean_ms: number; current_mean_ms: number; baseline_p50_ms: number; current_p50_ms: number; delta_ms: number; services: Contribution[] | null; operations: Contribution[] | null; confidence: 'strong' | 'moderate' | 'weak' | 'none'; verdict: string; caveats: string[]; exemplar_traces: string[] | null }
export type Severity = 'info' | 'warning' | 'critical'
export type Alert = { id: number; rule_id: number; rule: string; kind: string; metric: string; severity: Severity; state: 'pending' | 'firing' | 'resolved'; service?: string; op?: string; host?: string; value: number; expected: number; peak: number; summary: string; onset_ns: number; started_ns: number; fired_ns?: number; resolved_ns?: number; root_cause?: RootCause }
export type Delivery = { id: number; channel: string; event: string; attempts: number; state: 'queued' | 'sent' | 'failed'; error?: string; updated_ns: number }
export type Rule = { id: number; name: string; enabled: boolean; kind: 'threshold' | 'anomaly'; metric: string; service: string; op: string; compare?: string; threshold?: number; window_s?: number; min_count?: number; for_s: number; resolve_s: number; severity: Severity }
export type ErrorGroup = { fingerprint: string; service: string; op: string; type: string; message: string; stack?: string; count: number; first_seen_ns: number; last_seen_ns: number; sample_trace?: string; status: 'open' | 'resolved' | 'ignored'; regressed: boolean; in_range?: number; spark?: { t: number; count: number }[] }
export type LogRow = { time_ns: number; service: string; host?: string; severity: number; severity_text: string; body: string; attrs?: Record<string, unknown>; trace_id: string; span_id: string }
export type TraceSpan = {
  span_id: string; parent_id: string; name: string; kind: string; start_ns: number; error: boolean; status_msg?: string; attrs?: Record<string, unknown>
  events?: { time_ns: number; name: string; attrs?: Record<string, unknown> }[]; links?: { trace_id: string; span_id: string }[]
  service: string; host?: string; resource?: { id: string; attrs: Record<string, unknown> }; op: string; db_system?: string; db_statement?: string
  depth: number; offset_ms: number; duration_ms: number; self_ms: number; critical_ms: number; skew_ms?: number; orphan?: boolean; children: number
}
export type Trace = {
  trace_id: string; start: number; duration_ms: number; root_duration_ms: number; complete: boolean; spans: TraceSpan[]
  critical_path: { span_id: string; start_ms: number; end_ms: number }[]
  services: { service: string; spans: number; errors: number; self_ms: number; critical_ms: number; share: number }[]
  repeated_queries: { parent_id: string; service: string; statement: string; count: number; total_ms: number }[]
}
export type MetricSeries = { service: string; host: string; type: string; unit: string; attrs: Record<string, unknown> | null; points: { t: number; count: number; avg: number; min: number; max: number; last: number; sum: number; p50?: number; p95?: number; p99?: number }[] | null }
export type Query = Red & { hash: string; statement: string; system: string; total_ms: number }
export type NPlusOne = { service: string; op: string; hash: string; statement: string; traces: number; avg_repeats: number; max_repeats: number; avg_total_ms: number; first_seen_ns: number; last_seen_ns: number; sample_trace: string }
export type User = { id: number; name: string; role: 'admin' | 'viewer' }
export type Key = { id: number; name: string; prefix: string; scope: 'ingest' | 'read'; created: number }
export type Status = { version: string; stats: { spans: number; traces: number; logs: number; series: number; rollups: number; bytes: number; queued: number; edges_unpaired: number }; channels: string[] | null; claude: boolean; settings: Record<string, string | number> }

'use client'

import { CircleAlert } from 'lucide-react'
import Link from 'next/link'
import { query } from '@/lib/api'
import { dur, stamp } from '@/lib/format'
import type { TraceSummary } from '@/lib/types'
import { Service, Table } from './ui'

export const traceHref = (id: string, span?: string) => `/traces/${query({ id, span })}`

export function TraceTable({ traces, more, file }: { traces: TraceSummary[]; more?: React.ReactNode; file?: string }) {
  const max = Math.max(...traces.map((t) => t.duration_ns), 1)
  return (
    <Table caption="Traces" file={file} rows={traces} limit={100} more={more} id={(t) => t.trace_id} columns={[
      { key: 'name', label: 'Request', sort: (t) => t.root_op, cell: (t) => <Link href={traceHref(t.trace_id)} className="clip">{t.root_op || 'root not received'}</Link> },
      { key: 'svc', label: 'Entry', hide: 's', sort: (t) => t.root_service, cell: (t) => t.root_service ? <Service name={t.root_service} /> : <span className="muted">unknown</span> },
      { key: 'dur', label: 'Duration', sort: (t) => t.duration_ns / 1e6, cell: (t) => <span className="meter"><span className="num" style={{ width: 58 }}>{dur(t.duration_ns / 1e6)}</span><i className="hide-s" style={{ width: Math.max(2, (110 * t.duration_ns) / max) }} /></span> },
      { key: 'spans', label: 'Spans', num: true, hide: 'm', sort: (t) => t.spans, cell: (t) => t.spans },
      { key: 'services', label: 'Services', num: true, hide: 'm', sort: (t) => t.services.length, cell: (t) => <span title={t.services.join(', ')}>{t.services.length}</span> },
      { key: 'errors', label: 'Failed', num: true, sort: (t) => t.errors, cell: (t) => t.errors ? <span className="tag bad"><CircleAlert size={14} aria-hidden="true" />{t.errors}</span> : <span className="muted">0</span> },
      { key: 'start', label: 'Started', num: true, hide: 's', sort: (t) => t.start_ns / 1e6, cell: (t) => stamp(t.start_ns / 1e6) },
    ]} />
  )
}

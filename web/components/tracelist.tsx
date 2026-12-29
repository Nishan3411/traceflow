'use client'

import { CircleAlert } from 'lucide-react'
import Link from 'next/link'
import { query } from '@/lib/api'
import { dur, stamp } from '@/lib/format'
import type { TraceSummary } from '@/lib/types'
import { Service, Table } from './ui'

export function TraceTable({ traces }: { traces: TraceSummary[] }) {
  const max = Math.max(...traces.map((t) => t.duration_ns), 1)
  return (
    <Table caption="Traces" rows={traces} id={(t) => t.trace_id} columns={[
      { key: 'name', label: 'Request', cell: (t) => <Link href={`/traces/${query({ id: t.trace_id })}`} className="clip">{t.root_op || 'root not received'}</Link> },
      { key: 'svc', label: 'Entry', sort: (t) => t.root_service, cell: (t) => t.root_service ? <Service name={t.root_service} /> : <span className="muted">unknown</span> },
      { key: 'dur', label: 'Duration', sort: (t) => t.duration_ns, cell: (t) => <div className="row" style={{ flexWrap: 'nowrap' }}><span className="num" style={{ width: 62 }}>{dur(t.duration_ns / 1e6)}</span><span style={{ height: 8, width: Math.max(2, (90 * t.duration_ns) / max), background: 'var(--s1)', borderRadius: '0 2px 2px 0' }} /></div> },
      { key: 'spans', label: 'Spans', num: true, sort: (t) => t.spans, cell: (t) => t.spans },
      { key: 'services', label: 'Services', num: true, sort: (t) => t.services.length, cell: (t) => <span title={t.services.join(', ')}>{t.services.length}</span> },
      { key: 'errors', label: 'Errors', num: true, sort: (t) => t.errors, cell: (t) => t.errors ? <span className="bad row" style={{ gap: 4, justifyContent: 'end' }}><CircleAlert size={13} aria-hidden="true" />{t.errors}</span> : <span className="muted">0</span> },
      { key: 'start', label: 'Started', num: true, sort: (t) => t.start_ns, cell: (t) => stamp(t.start_ns / 1e6) },
    ]} />
  )
}

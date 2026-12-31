'use client'

import Link from 'next/link'
import { useTime } from '@/lib/time'
import { Empty } from './ui'

/** Shown wherever requests would be. The usual reasons are a period without traffic and a server without senders. */
export function Setup() {
  const { setRange, goLive } = useTime()
  return (
    <Empty title="No requests in this period">
      <p>If services already send to this server, a longer period may show them. If not, connect the first one.</p>
      <div className="row"><button className="btn" onClick={() => { goLive(); setRange('24h') }}>Show the last 24 hours</button><Link className="btn primary" href="/integrations/">Connect a service</Link></div>
    </Empty>
  )
}

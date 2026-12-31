'use client'

import { Boxes, CornerDownRight, ListTree, Search } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useEffect, useMemo, useRef, useState } from 'react'
import { query, useApi } from '@/lib/api'
import { PAGES } from '@/lib/pages'
import { useTime } from '@/lib/time'
import type { Red } from '@/lib/types'
import { Dialog } from './ui'

type Hit = { group: string; name: string; note: string; icon: React.ReactNode; run: () => void }

/** Pages, services, endpoints, trace IDs and commands in one field. */
export function Palette({ commands, onClose }: { commands: [string, string, () => void][]; onClose: () => void }) {
  const router = useRouter()
  const { q } = useTime()
  const [text, setText] = useState('')
  const [at, setAt] = useState(0)
  const list = useRef<HTMLUListElement>(null)
  const ends = useApi<{ endpoints: Red[] }>(`endpoints${query(q)}`, { live: false })
  const typed = text.trim()
  const hits = useMemo(() => {
    const words = typed.toLowerCase().split(/\s+/)
    const has = (s: string) => words.every((w) => s.toLowerCase().includes(w))
    const go = (href: string) => () => router.push(href)
    const out: Hit[] = []
    if (/^[0-9a-f]{32}$/i.test(typed)) out.push({ group: 'Trace', name: typed.slice(0, 16) + '…', note: 'Open this trace', icon: <ListTree size={18} />, run: go(`/traces/${query({ id: typed.toLowerCase() })}`) })
    const all = ends.data?.endpoints ?? []
    if (typed) {
      for (const s of [...new Set(all.map((e) => e.service))]) if (has(s)) out.push({ group: 'Services', name: s, note: 'Service', icon: <Boxes size={18} />, run: go(`/services/${query({ name: s })}`) })
      for (const e of all) if (has(`${e.op} ${e.service}`)) out.push({ group: 'Endpoints', name: e.op!, note: e.service, icon: <CornerDownRight size={18} />, run: go(`/services/${query({ name: e.service, op: e.op })}`) })
    }
    for (const p of PAGES) if (has(`${p.name} ${p.about}`)) out.push({ group: 'Pages', name: p.name, note: p.about, icon: <p.icon size={18} />, run: go(p.href) })
    for (const [name, note, run] of commands) if (has(`${name} ${note}`)) out.push({ group: 'Commands', name, note, icon: <CornerDownRight size={18} />, run })
    if (typed.length > 2) out.push({ group: 'Search', name: typed, note: 'In the logs of this period', icon: <Search size={18} />, run: go(`/logs/${query({ q: typed })}`) })
    return out
  }, [typed, ends.data, commands, router])
  const on = Math.min(at, hits.length - 1)
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }) }, [on])
  const pick = (h?: Hit) => { if (h) { onClose(); setTimeout(h.run) } }
  return (
    <Dialog title="Go to" bare onClose={onClose} className="palette">
      <div className="palette-field">
        <Search size={18} aria-hidden="true" />
        <input role="combobox" aria-label="Page, service, endpoint or trace ID" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={hits.length ? `hit-${on}` : undefined} autoComplete="off" spellCheck={false} autoFocus
          placeholder="Service, endpoint, page or trace ID" value={text} onChange={(e) => { setText(e.target.value); setAt(0) }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') setAt((on + 1) % hits.length)
            else if (e.key === 'ArrowUp') setAt((on - 1 + hits.length) % hits.length)
            else if (e.key === 'Enter') pick(hits[on])
            else return
            e.preventDefault()
          }} />
      </div>
      <ul role="listbox" id="palette-list" aria-label="Results" ref={list}>
        {hits.map((h, i) => (
          <li key={`${h.group} ${h.name} ${h.note}`} role="option" id={`hit-${i}`} aria-selected={i === on} onClick={() => pick(h)} onPointerMove={() => setAt(i)}>
            {h.icon}<b>{h.name}</b><span>{h.note}</span>{h.group !== hits[i - 1]?.group && <i>{h.group}</i>}
          </li>
        ))}
      </ul>
      {!hits.length && <p className="hint" style={{ padding: 16 }}>Nothing has that name.</p>}
    </Dialog>
  )
}

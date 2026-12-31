'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useState } from 'react'
import { Logo } from './logo'
import { REPO } from './repo'

const LINKS: [string, string][] = [['/#slow', 'Try it'], ['/#incident', 'An incident'], ['/measurements/', 'Measurements'], ['/docs/', 'Install']]

export function Header() {
  const path = usePathname()
  const [open, setOpen] = useState(false)
  useEffect(() => setOpen(false), [path])
  useEffect(() => {
    if (!open) return
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [open])
  return (
    <header className="bar-top" data-open={open || undefined}>
      <a className="skip" href="#main">Skip to content</a>
      <Link href="/" className="brand" aria-label="TraceFlow, home"><Logo /><span>TraceFlow</span></Link>
      <Trace key={path} />
      <button type="button" className="btn bar-menu" aria-expanded={open} aria-controls="nav" onClick={() => setOpen(!open)}>{open ? 'Close' : 'Menu'}</button>
      <nav id="nav" aria-label="Main">
        {LINKS.map(([href, name]) => <Link key={href} href={href} onClick={() => setOpen(false)} aria-current={path === href ? 'page' : undefined}>{name}</Link>)}
        <a href={REPO}>Source</a>
      </nav>
    </header>
  )
}

type Part = { e: HTMLElement; name: string; from: number; to: number }

/** The page as a trace: a bar for every part, as long as the part is, and the one on screen is orange. */
function Trace() {
  const [parts, setParts] = useState<Part[]>([])
  const [at, setAt] = useState(0)
  useEffect(() => {
    const measure = () => {
      const full = document.documentElement.scrollHeight - innerHeight || 1
      setParts([...document.querySelectorAll<HTMLElement>('main [data-part], .page section')].map((e) => { const y = e.getBoundingClientRect().top + scrollY; return { e, name: e.dataset.part ?? e.querySelector('h2')?.textContent ?? '', from: Math.min(1, y / full), to: Math.min(1, (y + e.offsetHeight) / full) } }))
    }
    const move = () => setAt(Math.min(1, scrollY / (document.documentElement.scrollHeight - innerHeight || 1)))
    const size = new ResizeObserver(() => { measure(); move() })
    size.observe(document.body)
    addEventListener('scroll', move, { passive: true })
    return () => { size.disconnect(); removeEventListener('scroll', move) }
  }, [])
  const on = parts.findLastIndex((p) => at + 0.004 >= p.from)
  return (
    <div className="page-trace" aria-hidden="true">
      {parts.map((p, i) => <b key={p.name} onClick={() => p.e.scrollIntoView()} title={p.name} data-on={i === on || undefined} style={{ left: `${p.from * 100}%`, width: `${Math.max(0.8, (p.to - p.from) * 100)}%`, top: `${(i % 4) * 6 + 2}px` }} />)}
      <i style={{ left: `${at * 100}%` }} />
    </div>
  )
}

export function Footer() {
  return (
    <footer className="foot-site">
      <Logo size={40} />
      <p>TraceFlow is an open-source portfolio project by Nishant Panchal, built with AI assistance. Every request on this site was recorded from the demo shop, whose traffic and faults are generated.</p>
      <ul>
        <li><Link href="/docs/">Install</Link></li>
        <li><Link href="/measurements/">Measurements</Link></li>
        <li><a href={REPO}>Source code</a></li>
        <li><a href={`${REPO}/blob/main/LICENSE`}>MIT licence</a></li>
      </ul>
    </footer>
  )
}

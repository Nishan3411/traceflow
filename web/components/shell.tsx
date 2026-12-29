'use client'

import { Bell, Boxes, Bug, Cpu, Database, GitCompareArrows, LayoutDashboard, ListTree, LogOut, Menu, Moon, ScrollText, Settings, Share2, Sun, X } from 'lucide-react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { Suspense, useEffect, useMemo, useState } from 'react'
import { ApiError, LiveProvider, RANGES, call, useApi, useLive } from '@/lib/api'
import { ServiceColors, assign } from '@/lib/colors'
import { num } from '@/lib/format'
import type { Red, User } from '@/lib/types'

const NAV = [
  ['/', 'Overview', LayoutDashboard],
  ['/services/', 'Services', Boxes],
  ['/traces/', 'Traces', ListTree],
  ['/map/', 'Service map', Share2],
  ['/databases/', 'Databases', Database],
  ['/errors/', 'Errors', Bug],
  ['/logs/', 'Logs', ScrollText],
  ['/infrastructure/', 'Infrastructure', Cpu],
  ['/alerts/', 'Alerts', Bell],
  ['/compare/', 'Compare', GitCompareArrows],
  ['/settings/', 'Settings', Settings],
] as const

export function Logo() {
  return (
    <svg width="24" height="24" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="5" fill="var(--ink)" />
      <path d="M5 10h9M10 16h14M19 22h8" stroke="var(--surface)" strokeWidth="4" />
    </svg>
  )
}

/** Signs in or sends the visitor to the sign-in page, then draws the frame. */
export function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname()
  const router = useRouter()
  const [user, setUser] = useState<User | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const isLogin = path.startsWith('/login')

  useEffect(() => {
    if (isLogin) return setUser(null)
    const out = () => {
      setUser(null)
      const here = window.location.pathname + window.location.search
      router.replace(`/login/${here === '/' ? '' : `?next=${encodeURIComponent(here)}`}`)
    }
    window.addEventListener('traceflow:signed-out', out)
    setError('')
    if (!user) call<User>('GET', 'me').then(setUser, (e: ApiError) => e.status !== 401 && setError(e.message))
    return () => window.removeEventListener('traceflow:signed-out', out)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLogin, attempt])

  if (isLogin) return <Suspense>{children}</Suspense>
  if (error)
    return (
      <div className="login">
        <div className="stack" role="alert">
          <h1>TraceFlow is not answering</h1>
          <p>{error}</p>
          <button className="btn primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
        </div>
      </div>
    )
  if (!user) return <div className="login" role="status"><span className="muted">Loading</span></div>
  return (
    <LiveProvider user={user}>
      <Frame path={path}>{children}</Frame>
    </LiveProvider>
  )
}

function Frame({ path, children }: { path: string; children: React.ReactNode }) {
  const { user, range, setRange, live, setLive, connected, spansPerSecond, firing, notice, dismiss } = useLive()
  const [open, setOpen] = useState(false)
  const [dark, setDark] = useState(false)
  const router = useRouter()
  // The colours come from a week of services, so changing the range on screen
  // does not repaint them.
  const known = useApi<{ services: Red[] }>('services?range=7d')
  const names = (known.data?.services ?? []).map((s) => s.service).sort().join('\n')
  const colors = useMemo(() => assign(names ? names.split('\n') : []), [names])

  useEffect(() => setDark(document.documentElement.dataset.theme === 'dark'), [])
  useEffect(() => setOpen(false), [path])
  useEffect(() => {
    if (!open) return
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [open])
  const flip = () => {
    const t = dark ? 'light' : 'dark'
    document.documentElement.dataset.theme = t
    localStorage.setItem('traceflow.theme', t)
    setDark(!dark)
  }
  const fixed = path.startsWith('/settings')
  return (
    <ServiceColors.Provider value={colors}>
      <a className="skip" href="#content">Skip to content</a>
      <div className="app">
        {open && <button className="scrim" aria-label="Close menu" onClick={() => setOpen(false)} />}
        <div className="side" data-open={open} id="side">
          <Link href="/" className="brand"><Logo />TraceFlow</Link>
          <nav className="nav" aria-label="Main">
            <ul>
              {NAV.map(([href, label, Icon]) => (
                <li key={href}>
                  <Link href={href} aria-current={(href === '/' ? path === '/' : path.startsWith(href)) ? 'page' : undefined}>
                    <Icon size={17} strokeWidth={1.8} aria-hidden="true" />
                    {label}
                    {href === '/alerts/' && firing > 0 && <span className="count">{firing}<span className="sr"> firing</span></span>}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          <div className="foot">
            <span>{user?.name} ({user?.role})</span>
            <span className="row" style={{ gap: 0, marginLeft: -8 }}>
              <button className="btn quiet" onClick={flip} aria-label={dark ? 'Use light colours' : 'Use dark colours'}>{dark ? <Sun size={16} /> : <Moon size={16} />}</button>
              <button className="btn quiet" onClick={() => call('POST', 'logout').finally(() => router.replace('/login/'))}><LogOut size={16} aria-hidden="true" />Sign out</button>
            </span>
          </div>
        </div>
        <main className="main" id="content" tabIndex={-1}>
          <div className="top">
            <button className="btn menu-btn" aria-expanded={open} aria-controls="side" aria-label="Menu" onClick={() => setOpen(true)}><Menu size={18} /></button>
            {!fixed && (
              <div className="seg" role="group" aria-label="Time range">
                {RANGES.map((r) => <button key={r} aria-pressed={r === range} onClick={() => setRange(r)}>{r}</button>)}
              </div>
            )}
            <button className="btn quiet" aria-pressed={live} onClick={() => setLive(!live)} style={{ marginLeft: 'auto' }}>
              <span className="livedot" data-on={live && connected} />
              {!connected ? 'Reconnecting' : !live ? 'Paused' : spansPerSecond === null ? 'Live' : `Live, ${num(spansPerSecond)} spans/s`}
            </button>
          </div>
          <Suspense>{children}</Suspense>
        </main>
      </div>
      <div aria-live="assertive">
        {notice && (
          <div className="toast">
            <div className="row between" style={{ flexWrap: 'nowrap' }}>
              <strong>{notice.rule} is firing</strong>
              <button className="btn quiet" aria-label="Dismiss" onClick={dismiss}><X size={16} /></button>
            </div>
            <p>{notice.summary}</p>
            <Link href={`/alerts/?id=${notice.id}`} onClick={dismiss}>Open the alert</Link>
          </div>
        )}
      </div>
    </ServiceColors.Provider>
  )
}

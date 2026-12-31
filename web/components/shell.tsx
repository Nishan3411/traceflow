'use client'

import { ChevronsLeft, ChevronsRight, LogOut, Menu as Burger, Moon, Search, Sun, X } from 'lucide-react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, LiveProvider, call, query, useApi, useLive } from '@/lib/api'
import { ServiceColors, assign } from '@/lib/colors'
import { glue, num } from '@/lib/format'
import { PAGES, pageOf } from '@/lib/pages'
import { RANGES } from '@/lib/span'
import { paint, setPrefs, useStored } from '@/lib/store'
import { TimeProvider, useTime } from '@/lib/time'
import type { Red, User } from '@/lib/types'
import { Palette } from './palette'
import { Strip } from './strip'
import { Dialog, Toasts, useSay } from './ui'

/** Three spans, each inside the one above, and the orange one is where the time went. */
export function Logo({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M2 4h20v4H2z" fill="currentColor" />
      <path d="M5 10h15v4H5z" fill="currentColor" opacity=".45" />
      <path d="M9 16h11v4H9z" fill="var(--wait-fill)" />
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
  const [prefs] = useStored('prefs')
  useEffect(() => paint(prefs), [prefs])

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
      <main className="alone">
        <div role="alert">
          <Logo size={32} />
          <h1>TraceFlow is not answering</h1>
          <p>{error}</p>
          <button className="btn primary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
        </div>
      </main>
    )
  if (!user) return <main className="alone" role="status"><span className="muted">Loading</span></main>
  return (
    <TimeProvider>
      <LiveProvider user={user}>
        <Toasts><Frame path={path}>{children}</Frame></Toasts>
      </LiveProvider>
    </TimeProvider>
  )
}

const KEYS: [string, string][] = [['⌘ K', 'Go to a page, service, endpoint or trace'], ['G, then a letter', 'Open a page. The letters are in the list of pages.'], ['Space', 'Play or pause, on the strip'], ['← →', 'Move the period on the strip, or read a chart'], ['Shift ← →', 'Change the length of the period on the strip'], ['↑ ↓', 'Move through the spans of a trace'], ['+ − 0', 'Zoom into a trace, or show all of it'], ['?', 'This list']]

function Frame({ path, children }: { path: string; children: React.ReactNode }) {
  const { user, connected, spansPerSecond, firing, notice, dismiss } = useLive()
  const time = useTime()
  const say = useSay()
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [find, setFind] = useState(false)
  const [help, setHelp] = useState(false)
  const [prefs] = useStored('prefs')
  const g = useRef(0)
  // The colours come from a week of services, so changing the period on screen does not repaint them.
  const known = useApi<{ services: Red[] }>('services?range=7d', { live: false })
  const names = (known.data?.services ?? []).map((s) => s.service).sort().join('\n')
  const colors = useMemo(() => assign(names ? names.split('\n') : []), [names])
  const page = pageOf(path)
  const dark = prefs.theme === 'dark' || (prefs.theme === 'system' && typeof matchMedia !== 'undefined' && matchMedia('(prefers-color-scheme: dark)').matches)
  const flip = useCallback(() => setPrefs({ theme: dark ? 'light' : 'dark' }), [dark])
  const link = useCallback(() => {
    const w = time.window(), p = new URLSearchParams(location.search)
    p.set('range', time.range)
    p.set('to', String(Math.round(w.to)))
    navigator.clipboard.writeText(`${location.origin}${location.pathname}?${p}`).then(() => say('Link copied. It shows this page and this period.'), () => say('The browser does not allow copying here.'))
  }, [time, say])

  useEffect(() => setOpen(false), [path])
  useEffect(() => { document.title = `${page?.name ?? 'Not found'} · TraceFlow` }, [page])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setFind((x) => !x); return }
      if (e.key === 'Escape') setOpen(false)
      if (e.metaKey || e.ctrlKey || e.altKey || el.matches('input, textarea, select, [contenteditable]') || document.querySelector('dialog[open]')) return
      if (Date.now() - g.current < 1200) { g.current = 0; const p = PAGES.find((x) => x.key === e.key); if (p) { e.preventDefault(); router.push(p.href) } return }
      if (e.key === 'g') g.current = Date.now()
      else if (e.key === '?') setHelp(true)
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [router])
  const commands = useMemo<[string, string, () => void][]>(() => [
    ['Live', 'Follow the present', time.goLive], ['Play back', 'Move through the past', () => time.play()],
    ...RANGES.map((r) => [`Last ${r}`, 'Length of the period', () => time.setRange(r)] as [string, string, () => void]),
    ['Copy a link to this view', 'With its period', link], [dark ? 'Light colours' : 'Dark colours', 'Appearance', flip], ['Keyboard shortcuts', '', () => setHelp(true)],
    ['Sign out', user.name, () => call('POST', 'logout').finally(() => router.replace('/login/'))],
  ], [time, link, dark, flip, user, router])

  return (
    <ServiceColors.Provider value={colors}>
      <a className="skip" href="#content">Skip to content</a>
      <div className="app" data-rail={prefs.rail}>
        {open && <button className="scrim" aria-label="Close menu" onClick={() => setOpen(false)} />}
        <div className="side" data-open={open} id="side">
          <Link href="/" className="brand"><Logo /><span>TraceFlow</span></Link>
          <nav aria-label="Main">
            {['Watch', 'Explore', 'Solve', 'Set up'].map((group) => (
              <div key={group}>
                <h2 id={`nav-${group}`}>{group}</h2>
                <ul aria-labelledby={`nav-${group}`}>
                  {PAGES.filter((p) => p.group === group).map((p) => (
                    <li key={p.href}>
                      <Link href={p.href} aria-current={p === page ? 'page' : undefined} title={prefs.rail ? undefined : p.name}>
                        <p.icon size={18} strokeWidth={1.75} aria-hidden="true" /><span>{p.name}</span>
                        {p.href === '/alerts/' && firing > 0 && <b className="count">{firing}<span className="sr"> firing</span></b>}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
          <div className="foot">
            <button onClick={() => setPrefs({ rail: !prefs.rail })} className="fold" aria-label={prefs.rail ? 'Hide the names' : 'Show the names'}>{prefs.rail ? <ChevronsLeft size={18} /> : <ChevronsRight size={18} />}<span>Hide names</span></button>
            <button onClick={() => call('POST', 'logout').finally(() => router.replace('/login/'))} aria-label={`Sign out ${user.name}`}><LogOut size={18} aria-hidden="true" /><span>Sign out {user.name}</span></button>
          </div>
        </div>
        <div className="body">
          <div className="top">
            <div className="topbar">
              <button className="btn quiet icon menu-btn" aria-expanded={open} aria-controls="side" aria-label="Menu" onClick={() => setOpen(true)}><Burger size={20} /></button>
              <strong className="bar-name">{page?.name}</strong>
              <button className="find" aria-label="Find a service, endpoint or trace ID, ⌘K" onClick={() => setFind(true)}><Search size={16} aria-hidden="true" /><span>Service, endpoint or trace ID</span><kbd>⌘K</kbd></button>
              <span className="feed" data-on={connected} role="status">{!connected ? 'Connecting' : spansPerSecond === null ? 'Connected' : <><b>{num(spansPerSecond)}</b> spans/s</>}</span>
              <button className="btn quiet icon" onClick={flip} aria-label={dark ? 'Use light colours' : 'Use dark colours'}>{dark ? <Sun size={18} /> : <Moon size={18} />}</button>
            </div>
            {page?.time && <Strip />}
          </div>
          <main id="content" tabIndex={-1}><Suspense>{children}</Suspense></main>
        </div>
      </div>
      {find && <Palette commands={commands} onClose={() => setFind(false)} />}
      {help && <Dialog title="Keyboard" onClose={() => setHelp(false)}><dl className="keys">{KEYS.map(([k, v]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{v}</dd></div>)}</dl><p className="hint">Pages: {PAGES.map((p) => `${p.key.toUpperCase()} ${p.name}`).join(', ')}.</p></Dialog>}
      <div aria-live="assertive">
        {notice && (
          <div className="toast alarm">
            <div>
              <strong>{notice.rule} is firing</strong>
              <p>{glue(notice.summary)}</p>
              <Link href={`/alerts/${query({ id: notice.id })}`} onClick={dismiss}>Open the alert</Link>
            </div>
            <button className="btn quiet icon" aria-label="Dismiss" onClick={dismiss}><X size={18} /></button>
          </div>
        )}
      </div>
    </ServiceColors.Provider>
  )
}

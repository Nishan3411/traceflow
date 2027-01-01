import { Activity, Bell, Boxes, Bug, Cpu, Database, Diff, Gauge, LayoutGrid, ListTree, type LucideIcon, Plug, ScrollText, Settings, Siren, Waypoints } from 'lucide-react'

export type Page = { href: string; name: string; about: string; icon: LucideIcon; key: string; group: string; time?: boolean }

/** All pages, in the order of the navigation. The key goes after G. */
export const PAGES: Page[] = [
  { href: '/', name: 'Overview', about: 'Every service on one time axis', icon: Gauge, key: 'o', group: 'Watch', time: true },
  { href: '/map/', name: 'Service map', about: 'Who calls whom, and how fast', icon: Waypoints, key: 'm', group: 'Watch', time: true },
  { href: '/dashboards/', name: 'Dashboards', about: 'Pages that you put together', icon: LayoutGrid, key: 'b', group: 'Watch', time: true },
  { href: '/services/', name: 'Services', about: 'Requests, failures and response times', icon: Boxes, key: 's', group: 'Explore', time: true },
  { href: '/traces/', name: 'Traces', about: 'Single requests from start to end', icon: ListTree, key: 't', group: 'Explore', time: true },
  { href: '/logs/', name: 'Logs', about: 'What the services wrote', icon: ScrollText, key: 'l', group: 'Explore', time: true },
  { href: '/explore/', name: 'Metrics', about: 'Any stored measurement', icon: Activity, key: 'x', group: 'Explore', time: true },
  { href: '/databases/', name: 'Databases', about: 'Slow and repeated queries', icon: Database, key: 'd', group: 'Explore', time: true },
  { href: '/infrastructure/', name: 'Infrastructure', about: 'Machines and processes', icon: Cpu, key: 'h', group: 'Explore', time: true },
  { href: '/alerts/', name: 'Alerts', about: 'What is wrong, and the rules', icon: Bell, key: 'a', group: 'Solve' },
  { href: '/incidents/', name: 'Incidents', about: 'What went wrong before, and how long it took', icon: Siren, key: 'i', group: 'Solve' },
  { href: '/compare/', name: 'Compare', about: 'Where a change in response time was spent', icon: Diff, key: 'c', group: 'Solve', time: true },
  { href: '/errors/', name: 'Errors', about: 'Grouped by type and place', icon: Bug, key: 'e', group: 'Solve', time: true },
  { href: '/integrations/', name: 'Integrations', about: 'Send data in, send alerts out', icon: Plug, key: 'n', group: 'Set up' },
  { href: '/settings/', name: 'Settings', about: 'Appearance, keys, users and storage', icon: Settings, key: ',', group: 'Set up' },
]
export const pageOf = (path: string) => PAGES.find((p) => (p.href === '/' ? path === '/' : path.startsWith(p.href)))

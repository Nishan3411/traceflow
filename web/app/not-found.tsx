import Link from 'next/link'

export default function NotFound() {
  return <div className="empty"><h1>There is no page here</h1><p>The address may be old. Every page is in the menu, and ⌘K finds services, endpoints and traces.</p><Link className="btn" href="/">Overview</Link></div>
}

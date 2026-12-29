import Link from 'next/link'

export default function NotFound() {
  return <div className="empty"><strong>There is no page at this address</strong><Link href="/">Go to the overview</Link></div>
}

import type { Metadata, Viewport } from 'next'
import '@fontsource-variable/inter/wght.css'
import '@fontsource-variable/geist-mono/wght.css'
import '@/styles/tokens.css'
import '@/styles/base.css'
import '@/styles/parts.css'
import '@/styles/views.css'
import { Shell } from '@/components/shell'

export const metadata: Metadata = { title: 'TraceFlow', description: 'Traces, metrics and logs for distributed applications' }
export const viewport: Viewport = { width: 'device-width', initialScale: 1 }

// Runs before the first paint, so a light page never flashes dark.
const theme = `try{var t=JSON.parse(localStorage.getItem('traceflow.prefs')||'{}').theme||'dark';if(t!=='system')document.documentElement.dataset.theme=t}catch(e){document.documentElement.dataset.theme='dark'}`

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: theme }} />
      </head>
      <body>
        <Shell>{children}</Shell>
      </body>
    </html>
  )
}

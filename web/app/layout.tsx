import type { Metadata, Viewport } from 'next'
import '@fontsource/ibm-plex-sans/latin-400.css'
import '@fontsource/ibm-plex-sans/latin-500.css'
import '@fontsource/ibm-plex-sans/latin-600.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import './globals.css'
import { Shell } from '@/components/shell'

export const metadata: Metadata = { title: 'TraceFlow', description: 'Traces, metrics and logs for distributed applications' }
export const viewport: Viewport = { width: 'device-width', initialScale: 1 }

// Runs before the first paint, so a dark page never flashes light.
const theme = `try{var t=localStorage.getItem('traceflow.theme');document.documentElement.dataset.theme=t||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light')}catch(e){}`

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

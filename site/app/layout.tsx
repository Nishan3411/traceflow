import '@fontsource-variable/inter/wght.css'
import '@fontsource-variable/geist-mono/wght.css'
import '../../web/styles/tokens.css'
import '../../web/styles/base.css'
import '../../web/styles/parts.css'
import './site.css'
import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import { preload } from 'react-dom'
import { Footer, Header } from '~/components/frame'

const FONT = new URL('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2', import.meta.url).href

export const metadata: Metadata = {
  title: { default: 'TraceFlow: follow every request', template: '%s | TraceFlow' },
  description: 'Send it OpenTelemetry data, and when something gets slow it says which service the time went to. One program with a dashboard and a database inside.',
}
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#101114', colorScheme: 'dark' }

export default function Layout({ children }: { children: ReactNode }) {
  preload(FONT, { as: 'font', type: 'font/woff2', crossOrigin: '' })
  return (
    <html lang="en" data-theme="dark">
      <body>
        <Header />
        <main id="main">{children}</main>
        <Footer />
      </body>
    </html>
  )
}

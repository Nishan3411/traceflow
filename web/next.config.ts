import type { NextConfig } from 'next'

const dev = process.env.NODE_ENV === 'development'

// Production is a static export served by the Go binary. In development the
// API is proxied to a running TraceFlow server.
const config: NextConfig = dev
  ? { trailingSlash: true, skipTrailingSlashRedirect: true, rewrites: async () => [{ source: '/api/:path*', destination: `${process.env.TRACEFLOW_API ?? 'http://127.0.0.1:7400'}/api/:path*` }] }
  : { output: 'export', trailingSlash: true, images: { unoptimized: true } }

export default config

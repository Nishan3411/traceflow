'use client'

import { useEffect, useState } from 'react'
import { Empty } from './ui'

export function Setup() {
  const [origin, setOrigin] = useState('')
  useEffect(() => setOrigin(window.location.origin), [])
  return (
    <Empty title="No requests have arrived in this period">
      <p>Point any OpenTelemetry SDK at this server, using an ingest key from Settings. If you have sent data before, choose a longer time range.</p>
      <pre>{`export OTEL_EXPORTER_OTLP_ENDPOINT=${origin}
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer <ingest key>"`}</pre>
    </Empty>
  )
}

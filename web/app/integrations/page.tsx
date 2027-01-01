'use client'

import { CircleCheck, CircleDashed } from 'lucide-react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { Code, Failure, Head, Load, Panel, Service, Tabs } from '@/components/ui'
import { call, query, useApi, useLive } from '@/lib/api'
import { ago, num } from '@/lib/format'
import type { Red, Status } from '@/lib/types'

const KINDS: [string, string][] = [['otel', 'Any OpenTelemetry SDK'], ['go', 'Go'], ['python', 'Python'], ['collector', 'Collector'], ['curl', 'Try with curl']]

function snippet(kind: string, url: string, key: string, grpc: string): { name: string; text: string }[] {
  const env = { name: 'Environment of your service', text: `export OTEL_SERVICE_NAME=my-service\nexport OTEL_EXPORTER_OTLP_ENDPOINT=${url}\nexport OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\nexport OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer ${key}"` }
  if (kind === 'go') return [env, { name: 'main.go', text: `import traceflow "github.com/Nishan3411/traceflow/sdk/go"\n\nstop, err := traceflow.Start(ctx, "my-service")\ndefer stop(context.Background())\n\ndb, err := traceflow.OpenDB("sqlite", "app.db", "sqlite", "app") // traced database/sql\nhttp.ListenAndServe(addr, traceflow.Middleware(mux))             // traced handlers` }]
  if (kind === 'python') return [env, { name: 'app.py', text: `import traceflow\n\ntraceflow.start("my-service")\napp = traceflow.wsgi(app)  # or traceflow.asgi(app)\ndb = traceflow.instrument_db(connection, "sqlite")  # any DB-API connection` }]
  if (kind === 'collector') return [{ name: 'otel-collector.yaml', text: `exporters:\n  otlphttp/traceflow:\n    endpoint: ${url}\n    headers:\n      authorization: "Bearer ${key}"\n\nservice:\n  pipelines:\n    traces: { receivers: [otlp], exporters: [otlphttp/traceflow] }\n    metrics: { receivers: [otlp], exporters: [otlphttp/traceflow] }\n    logs: { receivers: [otlp], exporters: [otlphttp/traceflow] }` }]
  if (kind === 'curl') return [{ name: 'Sends one request of 420 ms', text: `NOW=$(date +%s)\ncurl ${url}/v1/traces -H "Authorization: Bearer ${key}" -H 'Content-Type: application/json' -d '{"resourceSpans":[{\n  "resource":{"attributes":[{"key":"service.name","value":{"stringValue":"my-service"}}]},\n  "scopeSpans":[{"spans":[{"traceId":"'$(openssl rand -hex 16)'","spanId":"'$(openssl rand -hex 8)'","name":"GET /hello","kind":2,\n    "startTimeUnixNano":"'$NOW'000000000","endTimeUnixNano":"'$NOW'420000000"}]}]}]}'` }]
  return [env, { name: 'Over gRPC, in place of the second and third line', text: `export OTEL_EXPORTER_OTLP_ENDPOINT=http://${grpc}\nexport OTEL_EXPORTER_OTLP_PROTOCOL=grpc` }]
}

export default function Page() {
  const { user } = useLive()
  const kind = useSearchParams().get('with') ?? 'otel'
  const router = useRouter()
  const s = useApi<Status>('status', { live: false })
  const [url, setUrl] = useState('')
  const [key, setKey] = useState('')
  const [error, setError] = useState('')
  useEffect(() => setUrl(location.origin), [])
  const make = () => call<{ secret: string }>('POST', 'keys', { name: `${KINDS.find(([k]) => k === kind)?.[1] ?? kind}, from Integrations`, scope: 'ingest' }).then((d) => { setKey(d.secret); setError('') }, (e) => setError(e.message))
  return (
    <div className="stack">
      <Head title="Integrations" lead="Anything that speaks OpenTelemetry can send traces, metrics and logs here. Nothing has to be replaced." />
      <Tabs label="Way to connect" at={kind} tabs={KINDS.map(([k, n]) => [k, n, `/integrations/${query({ with: k === 'otel' ? '' : k })}`])} />
      <Load of={s}>
        {(d) => (
          <div className="connect">
            <ol className="steps">
              <li>
                <h2>Get a key</h2>
                {error && <Failure message={error} />}
                {key ? <Code name="Copy it now. It is not shown again." text={key} /> : user.role === 'admin' ? <><p className="muted">Senders sign in with an ingest key. It can write, but not read.</p><button className="btn primary" onClick={make}>Create an ingest key</button></> : <p className="muted">Ask an administrator for an ingest key. Then put it in the place of &lt;ingest key&gt; below.</p>}
              </li>
              <li>
                <h2>{kind === 'curl' ? 'Send one request' : 'Point the service here'}</h2>
                {snippet(kind, url, key || '<ingest key>', String(d.settings.grpc || '127.0.0.1:7401')).map((x) => <Code key={x.name} {...x} />)}
                {(kind === 'go' || kind === 'python') && <p className="hint">The SDK is a thin layer over the official one. It is not in a package index yet, so it is used from the folder sdk/{kind} of the repository.</p>}
              </li>
              <li><h2>See it arrive</h2><Arrived /></li>
            </ol>
            <Panel title="Where alerts go" hint="Set by environment variables when the server starts, so that secrets never pass through this page.">
              <ul className="chan">
                {([['webhook', 'Webhook', 'TRACEFLOW_WEBHOOK_URL', 'Signed with a secret, sent again until it is received.'], ['email', 'E-mail', 'TRACEFLOW_SMTP_ADDR', 'Through your own mail server.'], ['sentinelx', 'SentinelX', 'SENTINELX_URL', 'As a security event, next to the others.']] as const).map(([id, name, env, about]) => {
                  const on = d.channels?.some((c) => c.toLowerCase().includes(id) || (id === 'email' && /smtp|mail/i.test(c)))
                  return <li key={id}>{on ? <CircleCheck size={18} className="ok" aria-hidden="true" /> : <CircleDashed size={18} aria-hidden="true" />}<div><b>{name}</b> <span className={on ? 'ok' : 'muted'}>{on ? 'connected' : 'not set up'}</span><p className="muted">{about}{!on && <> Set <code>{env}</code>.</>}</p></div></li>
                })}
              </ul>
              <button className="btn" onClick={() => router.push('/alerts/?tab=rules')}>What becomes an alert</button>
            </Panel>
          </div>
        )}
      </Load>
    </div>
  )
}

/** Asks for the services of the last five minutes, whatever period the pages show. */
function Arrived() {
  const { beat } = useLive()
  const [rows, setRows] = useState<Red[] | null>(null)
  useEffect(() => {
    const ask = () => call<{ services: Red[] }>('GET', 'services?range=5m').then((d) => setRows(d.services), () => {})
    ask()
    const t = setInterval(ask, 5000)
    return () => clearInterval(t)
  }, [beat])
  if (!rows?.length) return <p role="status"><CircleDashed size={18} className="spin" aria-hidden="true" /> Waiting for the first request. This page checks every five seconds.</p>
  return <div role="status"><p className="muted">Sending in the last five minutes:</p><ul className="arrived">{rows.map((s) => <li key={s.service}><Service name={s.service} /><span className="num">{num(s.count)}</span><span className="muted">{s.spark?.length ? ago(s.spark.at(-1)!.t) : ''}</span></li>)}</ul><Link className="btn" href="/">Open the overview</Link></div>
}

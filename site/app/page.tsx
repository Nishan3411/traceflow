import Link from 'next/link'
import { Replay } from '~/components/replay'
import { BASE, REPO } from '~/components/repo'
import { Slowdown } from '~/components/slowdown'
import { Story } from '~/components/story'
import { fact, normal, slow } from '~/lib/data'

const PAGES: [string, string][] = [
  ['Traces', 'a waterfall to zoom, search and play back, with the log lines of the same request'],
  ['Service map', 'drawn from the calls themselves, where slow calls look slow'],
  ['Logs and metrics', 'over the same period as everything else on screen'],
  ['Databases', 'statements without their values, slowest first, and queries that repeat in a loop'],
  ['Errors', 'grouped by where they were thrown, reopened if they come back'],
  ['Alerts and incidents', 'found by comparison with normal, with the likely cause attached'],
  ['Dashboards', 'nine kinds of panels, arranged by you'],
  ['The strip', 'one timeline for all pages. Drag it into the past, and press play'],
]

export default function Home() {
  return (
    <>
      <Story slow={slow} normal={normal} fact={fact} />
      <Slowdown />
      <Replay />
      <section className="app-part" id="app" data-part="The app" aria-labelledby="app-title">
        <header>
          <h2 id="app-title">Every request keeps its story.</h2>
          <p className="lede">The dashboard is part of the program. Nothing to set up, and no second system to look after.</p>
        </header>
        <img src={`${BASE}/app.webp`} width={1600} height={1000} loading="lazy" alt="The waterfall of a slow checkout in the app. One long orange bar, authorize card in payment, fills the time that all other bars wait for. A panel shows what would happen if it were faster." />
        <dl>{PAGES.map(([name, what]) => <div key={name}><dt>{name}</dt><dd>{what}</dd></div>)}</dl>
      </section>
      <section className="start" id="docs" data-part="Install" aria-labelledby="start-title">
        <header>
          <h2 id="start-title">Three lines in the services you already have.</h2>
          <p className="lede">TraceFlow speaks OpenTelemetry, so any of its SDKs can send to it unchanged. For Go and Python there are thin helpers.</p>
        </header>
        <div className="start-body">
          <pre tabIndex={0} aria-label="Settings for a service">{`OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:7400
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer tf_ingest_..."`}</pre>
          <div>
            <p>It is one program and one database file, for one machine. There is no cluster, and everyone who signs in sees all data.</p>
            <p className="after"><Link className="btn primary" href="/docs/">Install it</Link><a className="btn quiet" href={`${REPO}/blob/main/README.md#limitations`}>All known limits</a></p>
          </div>
        </div>
      </section>
    </>
  )
}

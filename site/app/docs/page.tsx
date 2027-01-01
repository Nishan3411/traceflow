import type { Metadata } from 'next'
import { REPO } from '~/components/repo'

export const metadata: Metadata = { title: 'Install', description: 'Run the TraceFlow demo, send data from your own services, and set up alerts and backups.' }
const SETTINGS: [string, string][] = [
  ['TRACEFLOW_ADDR', '127.0.0.1:7400. The dashboard, the API and OTLP over HTTP.'],
  ['TRACEFLOW_GRPC_ADDR', '127.0.0.1:7401. OTLP over gRPC. off turns it off.'],
  ['TRACEFLOW_DATA_DIR', 'data. Everything it stores is in here.'],
  ['TRACEFLOW_ADMIN_PASSWORD', 'Used at the first start. Without it, one is made and printed once.'],
  ['TRACEFLOW_SPAN_RETENTION', '7d. TRACEFLOW_LOG_RETENTION does the same for logs.'],
  ['TRACEFLOW_MAX_DB_MB', '0, no limit. Above it, the oldest spans and logs go first.'],
  ['TRACEFLOW_WEBHOOK_URL', 'Where alerts are sent, signed if you also set a secret. E-mail works too.'],
  ['ANTHROPIC_API_KEY', 'Empty. With a key, Claude puts the likely cause into words. It receives a summary of the analysis for that.'],
]

export default function Docs() {
  return (
    <article className="page">
      <header>
        <h1>Install</h1>
        <p className="lede">You need Go 1.27 and Node 26 to build it. After that it is a single file.</p>
      </header>
      <section>
        <h2>See the demo first</h2>
        <div>
          <pre tabIndex={0}>{`git clone ${REPO}.git
cd traceflow
make demo`}</pre>
          <p>This starts TraceFlow and a shop of five real programs that call each other. After two and a half minutes the payment service gets slow. Open <code>http://127.0.0.1:7400</code>, sign in with the password that was printed, and watch how it is noticed.</p>
        </div>
      </section>
      <section>
        <h2>Then your own services</h2>
        <div>
          <pre tabIndex={0}>{`make build
./bin/traceflow`}</pre>
          <ol className="steps">
            <li>The first start prints a password and an ingest key. Both appear only once.</li>
            <li>Set these three variables for every service that has an OpenTelemetry SDK:</li>
          </ol>
          <pre tabIndex={0}>{`export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:7400
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer tf_ingest_..."`}</pre>
          <p>The page Integrations in the app has the same for Go, Python, the OpenTelemetry Collector and curl, with your key already in place.</p>
        </div>
      </section>
      <section>
        <h2>Go</h2>
        <div>
          <pre tabIndex={0}>{`import traceflow "github.com/Nishan3411/traceflow/sdk/go"

stop, err := traceflow.Start(ctx, "orders")
defer stop(context.Background())

db, err := traceflow.OpenDB("sqlite", "orders.db", "sqlite", "orders")
http.ListenAndServe(addr, traceflow.Middleware(mux))`}</pre>
        </div>
      </section>
      <section>
        <h2>Python</h2>
        <div>
          <pre tabIndex={0}>{`import traceflow

traceflow.start("billing")
app = traceflow.wsgi(app)  # or traceflow.asgi(app)
db = traceflow.instrument_db(sqlite3.connect(path), "sqlite")`}</pre>
          <p>Neither SDK is in a package index yet. Use them from the folder <code>sdk</code>.</p>
        </div>
      </section>
      <section>
        <h2>Alerts</h2>
        <div>
          <p>Anomaly detection is on from the start. It learns what is normal for every endpoint and needs a few minutes of traffic for that. For fixed limits, write a rule under Alerts.</p>
        </div>
      </section>
      <section>
        <h2>Settings</h2>
        <div>
          <p>Environment variables, with their defaults. <a href={`${REPO}/blob/main/.env.example`}>The full list</a> is in the repository.</p>
          <dl className="pairs">{SETTINGS.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        </div>
      </section>
      <section>
        <h2>Before others can reach it</h2>
        <div>
          <p>It listens only on your own machine, and speaks plain HTTP. Put a proxy with TLS in front, set your own secrets and rehearse a backup. <a href={`${REPO}/blob/main/docs/DEPLOYMENT.md`}>The guide for that</a> also says what has not been tested.</p>
          <pre tabIndex={0}>./bin/traceflow backup /backups/today</pre>
        </div>
      </section>
    </article>
  )
}

import type { Metadata } from 'next'
import { Average } from '~/components/average'
import { REPO } from '~/components/repo'

export const metadata: Metadata = { title: 'Measurements', description: 'How fast TraceFlow takes in and finds data, how many incidents its detector catches, and how all of it was measured.' }
const QUERIES: [string, string, string, string][] = [['Trace by ID', '0.3', '0.7', '1.1'], ['Newest 50 traces of a service', '0.2', '0.2', '0.3'], ['Slowest 50 traces of a service', '54.9', '57.0', '68.4'], ['Service overview', '51.7', '54.0', '64.5'], ['Endpoint table with percentiles', '3.3', '4.8', '5.1'], ['Service map', '4.4', '5.8', '6.0']]

export default function Page() {
  return (
    <article className="page">
      <header>
        <h1>Measurements</h1>
        <p className="lede">All of them were made on one laptop, an Apple M5 with 10 cores and 16 GB, on 30 December 2026. You can repeat each one with a single command.</p>
      </header>
      <section>
        <h2>Finding incidents</h2>
        <div>
          <p>Simulated traffic with labelled incidents, and with harmless surges and blips, over 110 series-days. The settings were chosen on other data than the results come from.</p>
          <h3>Incidents found, of 802</h3>
          <div className="measure">
            <div data-hot><span>TraceFlow</span><i style={{ width: '98%' }} /><b className="num">786</b></div>
            <div><span>Mean and 3 sigma</span><i style={{ width: '85.8%' }} /><b className="num">688</b></div>
          </div>
          <h3>False alarms per series-day</h3>
          <div className="measure">
            <div data-hot><span>TraceFlow</span><i style={{ width: '2.3%' }} /><b className="num">0.02</b></div>
            <div><span>Mean and 3 sigma</span><i style={{ width: '100%' }} /><b className="num">0.87</b></div>
          </div>
          <p>The simple method is faster: it needs 30 s in the median, and TraceFlow 50 s. It also found two drops in traffic more. The simulation is our own, so this compares two methods and promises nothing about your traffic.</p>
          <pre tabIndex={0}>make eval</pre>
        </div>
      </section>
      <section>
        <h2>Taking data in</h2>
        <div>
          <p>One million spans in 100,000 traces, sent over HTTP by 8 exporters. The senders ran on the same laptop. Of two runs, this is the slower one.</p>
          <dl className="stats"><div><dt>Until the last span was stored</dt><dd>139,017 spans/s</dd></div><div><dt>Space, with all indexes</dt><dd>302 bytes/span</dd></div><div><dt>Told to try again later</dt><dd>1,472 requests</dd></div></dl>
          <p>The last number is wanted. When the disk falls behind, TraceFlow asks the senders to wait instead of dropping data.</p>
          <pre tabIndex={0}>make bench</pre>
        </div>
      </section>
      <section>
        <h2>Finding it again</h2>
        <div>
          <p>The same million spans, 200 requests of each kind, measured from outside the server.</p>
          <div className="scroll" tabIndex={0} role="region" aria-label="Query times">
            <table>
              <thead><tr><th scope="col">Milliseconds</th><th scope="col" className="num">p50</th><th scope="col" className="num">p95</th><th scope="col" className="num">p99</th></tr></thead>
              <tbody>{QUERIES.map(([q, ...v]) => <tr key={q}><th scope="row">{q}</th>{v.map((x, i) => <td key={i} className="num">{x}</td>)}</tr>)}</tbody>
            </table>
          </div>
          <p>The slowest traces take the longest, because that search has to look at the whole period.</p>
        </div>
      </section>
      <section>
        <h2>Percentiles that are true</h2>
        <div>
          <p>It is tempting to store the 95th percentile of every ten seconds, and to take the average for a longer period. That gives a different number. TraceFlow stores how the times were spread, and adds the spreads up. The result is within 1% of the exact value for every period.</p>
          <Average />
        </div>
      </section>
      <section>
        <h2>What was not measured</h2>
        <div>
          <p>Production traffic, more than one machine, and Linux on x86. <a href={`${REPO}/blob/main/README.md#limitations`}>The known limits</a> are part of the documentation.</p>
        </div>
      </section>
    </article>
  )
}

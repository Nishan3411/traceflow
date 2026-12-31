// Checks a running TraceFlow in a real browser: errors on every page, overflow at every supported size, accessibility
// rules in both themes, and the main tasks.
//   BASE=http://127.0.0.1:7460 PASSWORD=... npm run check
// Use it with bin/demo after the first incident is over. It adds and removes a rule, a key and dashboards.
import { AxeBuilder } from '@axe-core/playwright'
import { chromium } from '@playwright/test'

const base = process.env.BASE ?? 'http://127.0.0.1:7400'
const problems = []
const sizes = [[1920, 1080], [1728, 1117], [1512, 982], [1440, 900], [1366, 768], [1280, 800], [1024, 768], [768, 1024], [430, 932], [390, 844], [375, 812]]
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined, args: process.platform === 'darwin' ? ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] })
const door = await browser.newContext()
const signed = await door.request.post(`${base}/api/v1/login`, { data: { user: process.env.TF_USER ?? 'admin', password: process.env.PASSWORD ?? '' } })
if (!signed.ok()) throw new Error('Give the password of the user admin in PASSWORD.')
const state = await door.storageState()
const get = async (path) => (await door.request.get(`${base}/api/v1/${path}`)).json()
const send = async (method, path, data) => { const r = await door.request.fetch(`${base}/api/v1/${path}`, { method, data }); return r.json() }

const alert = (await get('alerts')).alerts.find((a) => a.service === 'gateway' && a.root_cause?.exemplar_traces)
if (!alert) throw new Error('No incident on gateway yet. Start bin/demo and wait for the first one.')
const slow = alert.root_cause.exemplar_traces[0], group = (await get('errors?range=24h')).errors[0]
const kinds = ['latency', 'rate', 'errors', 'spread', 'stat', 'endpoints', 'volume', 'metric', 'note']
const board = (await send('POST', 'dashboards', { name: 'Check, every kind', body: { panels: kinds.map((kind, i) => ({ id: `p${i}`, kind, w: [6, 6, 4, 8, 3, 6, 12, 6, 3][i], service: kind === 'metric' ? '' : 'gateway', metric: 'system.cpu.utilization', text: 'Only a note.' })) } })).dashboard

const settle = async (page) => {
  await page.waitForFunction(() => document.querySelector('h1') && !document.querySelector('.loading') && !document.querySelector('.stale'), null, { timeout: 20000 })
  await page.waitForTimeout(80)
}
const open = async (path, options = {}) => {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', storageState: state, ...options })).newPage()
  page.on('pageerror', (e) => problems.push(`${path}: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error' && !/ 4\d\d /.test(m.text())) problems.push(`${path}: ${m.text().slice(0, 300)}`) })
  page.setDefaultTimeout(12000)
  await page.goto(base + path)
  await settle(page).catch(() => problems.push(`${path}: still loading after 20 seconds`))
  return page
}
const axe = async (page, where) => {
  await page.evaluate(() => scrollTo(0, 0))
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()
  for (const v of violations) problems.push(`${where}: ${v.id}, ${v.help}: ${v.nodes.slice(0, 3).map((n) => `${n.target.join(' ')} ${n.any[0]?.message ?? n.all[0]?.message ?? ''}`).join(' | ')}`)
}

const pages = ['/', '/map/', '/map/?at=orders', '/services/', '/services/?name=gateway', '/services/?name=orders&tab=endpoints', '/services/?name=orders&tab=calls', '/services/?name=orders&tab=queries', '/services/?name=orders&tab=errors', '/services/?name=orders&tab=process', '/services/?name=gateway&op=POST%20%2Fcheckout', '/services/?name=nobody', '/traces/', '/traces/?errors=1', '/traces/?min_ms=5000&service=gateway&range=24h', `/traces/?id=${slow}`, '/traces/?id=00000000000000000000000000000001', '/logs/', '/logs/?severity=13', '/logs/?q=zzzz', '/explore/', '/explore/?name=process.memory.usage', '/databases/', '/infrastructure/', '/alerts/', '/alerts/?tab=rules', `/alerts/?id=${alert.id}`, '/incidents/', `/incidents/?id=${alert.id}`, '/compare/', '/compare/?service=gateway&op=POST%20%2Fcheckout', '/errors/', `/errors/?id=${group.fingerprint}`, '/dashboards/', `/dashboards/?id=${board.id}`, '/integrations/', '/integrations/?with=curl', '/settings/', '/login/', '/nowhere/']
const queue = [...pages]
const looks = async () => {
  for (let path = queue.shift(); path; path = queue.shift()) {
    const page = await open(path)
    await axe(page, path)
    await page.evaluate(() => localStorage.setItem('traceflow.prefs', JSON.stringify({ theme: 'light' })))
    await page.reload()
    await settle(page).catch(() => problems.push(`${path}: still loading after 20 seconds`))
    if (await page.evaluate(() => document.documentElement.dataset.theme !== 'light')) problems.push(`${path}: the light theme is not kept`)
    await axe(page, `${path} light`)
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(70)
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      if (over > 0) problems.push(`${path} at ${width}: ${over}px too wide`)
    }
    await settle(page).catch(() => {})
    await axe(page, `${path} phone`)
    await page.context().close()
  }
}

let done = 0
const step = async (name, run) => {
  try { await run(); done++ } catch (e) { problems.push(`${name}: ${e.message.split('\n').slice(0, 4).join(' ')}`) }
}
const expect = (ok, text) => { if (!ok) throw new Error(text) }
const has = (page, part) => page.waitForFunction((p) => decodeURIComponent(location.href).includes(p), part, { timeout: 8000 })
const saved = async (page, name) => { const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name, exact: true }).first().click()]); return file.suggestedFilename() }

const waterfall = async () => {
  const p = await open(`/traces/?id=${slow}`)
  await step('trace: the longest wait is the injected fault', async () => {
    const row = p.locator('.wf-row', { hasText: 'authorize card' })
    await row.click()
    await p.locator('.dock h2', { hasText: 'authorize card' }).waitFor()
    await has(p, 'span=')
    await axe(p, 'an open span')
  })
  await step('trace: the 3D view shares the chosen span, turns, and can be put away', async () => {
    await p.locator('.request-space[data-depth="deep"]').waitFor()
    await p.locator('.request-space .space-names [data-tone="on"]', { hasText: 'authorize card' }).waitFor()
    const box = await p.locator('.request-space canvas').boundingBox()
    await p.mouse.move(box.x + box.width / 2, box.y + 60)
    await p.mouse.down()
    await p.mouse.move(box.x + box.width / 2 + 90, box.y + 80, { steps: 4 })
    await p.mouse.up()
    await p.getByRole('button', { name: 'Turn back' }).click()
    await p.getByRole('button', { name: '3D', exact: true }).click()
    await p.locator('.request-space').waitFor({ state: 'detached' })
    await p.getByRole('button', { name: '3D', exact: true }).click()
    await p.locator('.request-space[data-depth="deep"]').waitFor()
  })
  await step('trace: what if the slow span had been short', async () => {
    const before = await p.locator('.whatif p b').innerText()
    await p.getByLabel('Duration of this span').fill('0')
    await p.waitForFunction((b) => document.querySelector('.whatif p b').textContent !== b, before)
    expect(/ ms$/.test(await p.locator('.whatif p b').innerText()), 'without the fault it takes less than a second')
  })
  await step('trace: move by keyboard, collapse, zoom, show all', async () => {
    const n = await p.locator('.wf-row').count()
    await p.locator('.wf-row').first().focus()
    await p.keyboard.press('ArrowLeft')
    await p.waitForFunction(() => document.querySelectorAll('.wf-row').length === 1)
    await p.keyboard.press('ArrowRight')
    await p.waitForFunction((k) => document.querySelectorAll('.wf-row').length === k, n)
    await p.keyboard.press('ArrowDown')
    await p.keyboard.press('+')
    expect(await p.getByRole('button', { name: 'Zoom out' }).isEnabled(), 'it did not zoom')
    await p.keyboard.press('0')
    expect(await p.getByRole('button', { name: 'Zoom out' }).isDisabled(), 'it does not show all again')
  })
  await step('trace: search and the critical path', async () => {
    await p.getByLabel('Find spans').fill('payment')
    await p.waitForFunction(() => [...document.querySelectorAll('.wf-svc')].every((e) => e.textContent === 'payment') && document.querySelector('.wf-svc'))
    await p.getByLabel('Find spans').fill('')
    const all = await p.locator('.wf-row').count()
    await p.getByRole('button', { name: 'Only what it waited for' }).click()
    await p.waitForFunction((n) => document.querySelectorAll('.wf-row').length <= n && document.querySelectorAll('.wf-row .cp').length >= document.querySelectorAll('.wf-row').length, all)
  })
  await step('trace: ride through the request', async () => {
    await p.getByLabel('Pace of the playback').selectOption('0.1')
    await p.getByRole('button', { name: 'Play the request' }).click()
    await p.locator('.wf-now', { hasText: 'authorize card' }).waitFor()
    await p.locator('.wf-row[data-later]').first().waitFor()
    await axe(p, 'a ride')
    await p.getByRole('button', { name: 'Pause the request' }).click()
    await p.getByRole('button', { name: 'End playback' }).click()
    await p.locator('.wf-now').waitFor({ state: 'detached' })
  })
  await step('trace: a log line leads to its span, the file is saved', async () => {
    await p.locator('.log-lines button').first().click()
    await p.locator('.dock').waitFor()
    expect((await saved(p, 'JSON')).endsWith('.json'), 'no JSON')
  })
}
const period = async () => {
  const p = await open('/')
  const label = () => p.getByRole('slider', { name: 'Shown period' }).getAttribute('aria-valuetext')
  await step('period: drag on a lane, every page keeps it, back to live', async () => {
    const box = await p.locator('.lane .lane-plot svg').nth(1).boundingBox()
    await p.mouse.move(box.x + box.width * 0.7, box.y + 20)
    await p.mouse.down()
    await p.mouse.move(box.x + box.width * 0.9, box.y + 20, { steps: 5 })
    await p.mouse.up()
    await p.waitForFunction(() => document.querySelector('.strip').dataset.live === 'false')
    const words = await label()
    await p.getByRole('link', { name: 'Logs', exact: true }).click()
    await has(p, '/logs/')
    await settle(p)
    expect((await label()) === words, 'the period changed with the page')
    await p.getByRole('button', { name: 'Live', exact: true }).click()
    await p.waitForFunction(() => document.querySelector('.strip').dataset.live === 'true')
  })
  await step('overview: the landscape names the moment under the pointer', async () => {
    await p.goto(base)
    await settle(p)
    await p.locator('.skyline[data-depth="deep"]').waitFor()
    await p.evaluate(() => scrollTo(0, 0))
    const box = await p.locator('.skyline canvas').boundingBox()
    let found = false
    for (let i = 0; i < 60 && !found; i++) {
      await p.mouse.move(box.x + box.width * (0.98 - (i % 12) * 0.03), box.y + box.height * (0.35 + Math.floor(i / 12) * 0.1))
      found = await p.locator('.skyline .tip').isVisible()
    }
    expect(found, 'no bar was found')
  })
  await step('period: by keyboard and played back', async () => {
    await p.getByRole('slider', { name: 'Shown period' }).focus()
    await p.keyboard.press('ArrowLeft')
    const one = await label()
    await p.getByLabel('Playback speed').selectOption('10')
    await p.getByRole('button', { name: 'Play back' }).click()
    await p.waitForFunction((w) => document.querySelector('[role="slider"]').getAttribute('aria-valuetext') !== w, one)
    await p.getByRole('button', { name: 'Pause', exact: true }).click()
    await p.getByRole('slider', { name: 'Shown period' }).focus()
    await p.keyboard.press('End')
    await p.waitForFunction(() => document.querySelector('.strip').dataset.live === 'true')
  })
  await step('palette: find an endpoint, a trace ID, a command', async () => {
    await p.keyboard.press('ControlOrMeta+k')
    const field = p.getByRole('combobox', { name: 'Page, service, endpoint or trace ID' })
    await field.fill('checkout')
    await p.getByRole('option', { name: /POST \/checkout/ }).first().waitFor()
    await axe(p, 'the palette')
    await field.fill(slow)
    await p.keyboard.press('Enter')
    await has(p, slow)
    await p.keyboard.press('ControlOrMeta+k')
    await p.getByRole('combobox', { name: 'Page, service, endpoint or trace ID' }).fill('light colours')
    await p.keyboard.press('Enter')
    await p.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  })
  await step('G and a letter lead to a page, ? to the shortcuts', async () => {
    await p.keyboard.press('g')
    await p.keyboard.press('m')
    await has(p, '/map/')
    await settle(p)
    await p.keyboard.press('?')
    await p.getByRole('heading', { name: 'Keyboard' }).waitFor()
    await axe(p, 'the shortcuts')
    await p.keyboard.press('Escape')
  })
  await step('map: choose a service, read its calls', async () => {
    await p.locator('.map-node', { hasText: 'payment' }).click()
    await p.getByRole('complementary', { name: 'About payment' }).waitFor()
    await p.getByRole('heading', { name: 'Calls of payment' }).waitFor()
  })
}
const lists = async () => {
  const p = await open('/traces/?range=1h')
  await step('traces: filter, save the view, export, open', async () => {
    await p.getByLabel('Service', { exact: true }).selectOption('gateway')
    await has(p, 'service=gateway')
    await p.getByLabel('Endpoint', { exact: true }).selectOption('POST /checkout')
    await p.getByRole('button', { name: 'Slowest' }).click()
    await has(p, 'sort=slowest')
    await settle(p)
    await p.getByRole('button', { name: 'Save view' }).click()
    await p.getByLabel('Name', { exact: true }).fill('Slow checkouts')
    await p.keyboard.press('Enter')
    await p.getByRole('button', { name: 'Forget view' }).waitFor()
    expect((await saved(p, 'CSV')) === 'traces.csv', 'no CSV')
    await p.locator('tbody a').first().click()
    await p.locator('.wf-row').first().waitFor()
  })
  await step('traces: a dot opens its request', async () => {
    await p.goto(`${base}/traces/?range=1h`)
    await settle(p)
    const c = await p.locator('.plot svg circle').nth(3).boundingBox()
    await p.mouse.move(c.x + 2, c.y + 2)
    await p.locator('.plot .tip').waitFor()
    await p.mouse.down()
    await p.mouse.up()
    await has(p, 'id=')
  })
  await step('logs: expand a line, open its span, load older', async () => {
    await p.goto(`${base}/logs/?range=1h`)
    await settle(p)
    await p.getByRole('button', { name: 'Load older lines' }).click()
    await p.waitForFunction(() => document.querySelectorAll('.logs li').length > 200)
    await p.goto(`${base}/logs/?severity=9&service=orders&range=1h`)
    await settle(p)
    await p.locator('.logs li button').first().click()
    await axe(p, 'an open log line')
    await p.getByRole('link', { name: 'Open the trace' }).click()
    await p.locator('.wf-row').first().waitFor()
  })
  await step('errors: resolve and take it back', async () => {
    await p.goto(`${base}/errors/?range=24h`)
    await settle(p)
    const n = await p.locator('tbody tr').count()
    await p.getByRole('button', { name: 'Resolve', exact: true }).first().click()
    await p.locator('.toast', { hasText: 'resolved' }).waitFor()
    await p.locator('.toast').getByRole('button', { name: 'Undo' }).click()
    await p.locator('.toast', { hasText: 'is open' }).waitFor()
    await p.waitForFunction((k) => document.querySelectorAll('tbody tr').length === k, n)
  })
  await step('service: spread of response times and a chart as a table', async () => {
    await p.goto(`${base}/services/?name=gateway&range=1h`)
    await settle(p)
    await p.getByRole('img', { name: /^Spread of response times/ }).waitFor()
    await p.getByRole('button', { name: 'Table of Response time' }).click()
    expect((await p.getByRole('region', { name: 'Response time as a table' }).locator('tbody tr').count()) > 5, 'no rows')
    await axe(p, 'a chart as a table')
  })
}
const making = async () => {
  const p = await open('/dashboards/')
  await step('dashboards: start from a service, edit, undo, move, save, copy, delete', async () => {
    await p.getByRole('button', { name: 'New dashboard' }).click()
    await p.getByLabel('Name', { exact: true }).fill('Checkout')
    await p.getByLabel('Start with').selectOption('orders')
    await axe(p, 'a new dashboard')
    await p.getByRole('button', { name: 'Create' }).click()
    await p.locator('.tile').nth(8).waitFor()
    await p.getByRole('button', { name: 'Edit', exact: true }).click()
    await p.getByRole('button', { name: 'Add panel' }).click()
    await p.getByLabel('Shows').selectOption('note')
    await p.getByLabel('Text', { exact: true }).fill('Ask the payment team first.')
    await p.getByRole('button', { name: 'Add', exact: true }).click()
    await p.locator('.tile').nth(9).waitFor()
    await p.getByRole('button', { name: /^Move Text back/ }).click()
    await p.locator('.tile').nth(8).getByText('Ask the payment team first.').waitFor()
    await axe(p, 'a dashboard in work')
    await p.getByRole('button', { name: /^Actions for/ }).first().click()
    await p.getByRole('menuitem', { name: 'Remove' }).click()
    await p.waitForFunction(() => document.querySelectorAll('.tile').length === 9)
    await p.locator('.toast').getByRole('button', { name: 'Undo' }).click()
    await p.waitForFunction(() => document.querySelectorAll('.tile').length === 10)
    await p.getByRole('button', { name: 'Save', exact: true }).click()
    await p.locator('.toast', { hasText: 'Saved' }).waitFor()
    await p.reload()
    await p.locator('.tile').nth(8).getByText('Ask the payment team first.').waitFor()
    expect((await saved(p, 'Export')) === 'checkout.json', 'no file')
    await p.getByRole('link', { name: 'Dashboards', exact: true }).first().click()
    await p.getByRole('button', { name: 'Actions for Checkout' }).click()
    await p.getByRole('menuitem', { name: 'Delete' }).click()
    await p.getByRole('link', { name: 'Checkout', exact: true }).waitFor({ state: 'detached' })
  })
  await step('rules: write one, read it in words, turn it off, delete it', async () => {
    await p.goto(`${base}/alerts/?tab=rules`)
    await p.getByRole('button', { name: 'New rule' }).click()
    await p.getByLabel('Name', { exact: true }).fill('Check rule')
    await p.getByLabel(/^Limit/).fill('60000')
    await p.locator('.says', { hasText: 'above 60000 ms' }).waitFor()
    await axe(p, 'a new rule')
    await p.getByRole('button', { name: 'Save rule' }).click()
    await p.getByLabel('Check rule is on').click()
    await p.locator('.toast', { hasText: 'is off' }).waitFor()
    await p.getByRole('button', { name: 'Actions for Check rule' }).click()
    await p.getByRole('menuitem', { name: 'Delete' }).click()
    await axe(p, 'a confirmation')
    await p.getByRole('button', { name: 'Delete rule' }).click()
    await p.getByLabel('Check rule is on').waitFor({ state: 'detached' })
  })
  await step('integrations: a new key stands in every example and really works', async () => {
    await p.goto(`${base}/integrations/?with=collector`)
    await p.getByRole('button', { name: 'Create an ingest key' }).click()
    const key = (await p.locator('.steps li').first().locator('pre').innerText()).trim()
    expect((await p.locator('.steps li').nth(1).locator('pre').innerText()).includes(key), 'the example has no key')
    const r = await door.request.post(`${base.replace('7465', '7460')}/v1/traces`, { headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, data: { resourceSpans: [] } })
    expect(r.ok(), `the key is refused: ${r.status()}`)
    for (const k of (await get('keys')).keys.filter((k) => k.name.endsWith('from Integrations'))) await send('DELETE', `keys/${k.id}`)
  })
  await step('incident: from the list to the report and the cause', async () => {
    await p.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await p.goto(`${base}/incidents/?id=${alert.id}`)
    await p.getByRole('button', { name: 'Copy as a report' }).click()
    const text = await p.evaluate(() => navigator.clipboard.readText())
    expect(text.includes('## What happened') && text.includes('payment'), 'the report is not complete')
    await p.goto(`${base}/alerts/?id=${alert.id}`)
    await p.getByRole('button', { name: 'Explain in plain words' }).click()
    await p.locator('.told').waitFor()
    await axe(p, 'an explanation')
  })
  await step('settings: UTC and tight rows stay, reset brings the start back', async () => {
    await p.goto(`${base}/settings/`)
    await p.getByRole('button', { name: 'UTC' }).click()
    await p.getByRole('button', { name: 'Tight' }).click()
    await p.reload()
    await p.waitForFunction(() => document.documentElement.dataset.dense === 'true')
    await p.getByRole('button', { name: 'Reset', exact: true }).click()
    await p.getByRole('dialog').getByRole('button', { name: 'Reset' }).click()
    await p.waitForFunction(() => document.documentElement.dataset.dense === 'false')
  })
}
const phone = async () => {
  const p = await open('/', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  await step('phone: menu, a slow request, a span', async () => {
    await p.getByRole('button', { name: 'Menu', exact: true }).tap()
    await p.locator('.side').getByText('Traces', { exact: true }).waitFor()
    await p.waitForTimeout(400)
    await axe(p, 'the menu on a phone')
    await p.locator('.side').getByRole('link', { name: 'Traces' }).tap()
    await has(p, '/traces/')
    await settle(p)
    await p.goto(`${base}/traces/?id=${slow}`)
    await p.locator('.wf-row', { hasText: 'authorize card' }).tap()
    await p.locator('.dock').waitFor()
    await axe(p, 'a span on a phone')
  })
}
const entry = async () => {
  const p = await open('/login/', { storageState: undefined })
  await step('sign in: a wrong password is explained, a page is remembered', async () => {
    await p.goto(`${base}/logs/?severity=13`)
    await p.getByLabel('User', { exact: true }).fill('admin')
    await p.getByLabel('Password').fill('wrong password')
    await p.getByRole('button', { name: 'Sign in' }).click()
    await p.getByRole('alert').filter({ hasText: /\w/ }).first().waitFor()
    await p.getByLabel('Password').fill(process.env.PASSWORD)
    await p.getByRole('button', { name: 'Sign in' }).click()
    await has(p, '/logs/?severity=13')
    await p.locator('.logs, .empty').first().waitFor()
  })
}

const began = Date.now()
try {
  await Promise.all([looks(), looks(), looks(), looks(), waterfall(), period(), lists(), making(), phone(), entry()])
} finally {
  await send('DELETE', `dashboards/${board.id}`)
}
await browser.close()
console.log(problems.length ? [...new Set(problems)].join('\n') : `${pages.length} views at ${sizes.length} sizes, accessibility rules in both themes and ${done} tasks: no problems.`)
console.log(`${Math.round((Date.now() - began) / 1000)} s`)
process.exit(problems.length ? 1 : 0)

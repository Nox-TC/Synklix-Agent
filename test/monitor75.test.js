import { test } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'node:http'
import { renderMonitor, startMonitor } from '../src/monitor75/index.js'

const row = { version: 1, id: 'one', session: 'example', seq: 1, at: '2026-01-02T03:04:05.000Z',
  op: 'optimize', status: 'completed', ms: 12, before: 600, after: 120, origin: 'synthetic' }
const parsed = (html) => JSON.parse(html.match(/id="data">([\s\S]*?)<\/script>/)[1])
test('standalone export projects fields and distinguishes zero from absent counters', () => {
  const html = renderMonitor([
    { ...row, request: 'sensitive', response: 'sensitive', mac: 'sensitive', reason: '</script><img src=x>' },
    { ...row, id: 'two', seq: 2, usd: 0, cached: 0, input: 0 },
  ])
  assert.doesNotMatch(html, /sensitive|<img src=x>/)
  assert.match(html, /connect-src 'none'/)
  const data = parsed(html)
  assert.equal(data[0].usd, undefined)
  assert.equal(data[1].usd, 0)
  assert.equal(data[0].reason, '</script><img src=x>')
  assert.deepEqual(parsed(renderMonitor([])), [])
})

test('malformed telemetry and invalid ports fail before publication', async () => {
  for (const patch of [{ status: 'unsafe' }, { ms: -1 }, { at: 'today' }, { input: 1, cached: 4 }, { reread: 'false' }])
    assert.throws(() => renderMonitor([{ ...row, ...patch }]), { code: 'METRICS' })
  await assert.rejects(startMonitor({ read: () => [], port: -1 }), { code: 'METRICS' })
})

test('loopback rejects foreign requests and does not read before subscription', async (t) => {
  let n = 0
  const app = await startMonitor({ read: () => { n++; return [row] } })
  t.after(app.close)
  assert.equal(new URL(app.url).hostname, '127.0.0.1')
  const page = await fetch(app.url)
  assert.equal(page.headers.get('cache-control'), 'no-store')
  assert.match(await page.text(), /data-live="true"/)
  assert.equal((await fetch(new URL('/', app.url))).status, 404)
  assert.equal((await fetch(app.url, { method: 'POST' })).status, 403)
  assert.equal((await fetch(app.url + 'events', { headers: { Origin: 'https://example.com' } })).status, 403)
  const status = await new Promise((resolve,reject) => {
    get(app.url, { headers: { Host: 'example.com' } }, (res) => { res.resume(); resolve(res.statusCode) }).on('error',reject)
  })
  assert.equal(status,403)
  assert.equal(n,0)
})

test('stream appends new rows, resets on rotation and closes active readers', { timeout: 10000 }, async (t) => {
  let rows = [row]
  const app = await startMonitor({ read: async () => rows })
  t.after(app.close)
  const res = await fetch(app.url + 'events')
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  async function next() {
    while (!buffer.includes('event: ') || !buffer.endsWith('\n\n')) {
      const part = await reader.read()
      assert.equal(part.done,false)
      buffer += part.value
    }
    const match = /event: (\w+)\ndata: (.+)/.exec(buffer)
    buffer = ''
    return [match[1],JSON.parse(match[2])]
  }
  assert.deepEqual(await next(),['reset',[row]])
  const extra = { ...row, id:'two', seq:2, correct:false }
  rows.push(extra)
  assert.deepEqual(await next(),['append',[extra]])
  assert.deepEqual(parsed(await (await fetch(app.url + 'snapshot.html')).text()),rows)
  rows = []
  assert.deepEqual(await next(),['reset',[]])
  await app.close()
  await app.close()
})

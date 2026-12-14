import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { check } from '../core.js'

const asset = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')
const valid = (ok) => check(ok, 'METRICS', 'Expected bounded monitor events')
const word = (s) => typeof s === 'string' && s.length > 0 && s.length <= 512 && s.isWellFormed()
const integer = (n) => Number.isSafeInteger(n) && n >= 0
const flags = ['reread', 'verified', 'correct', 'refined', 'timed', 'fallback', 'cacheHit', 'retry', 'recovered']
const counters = ['before', 'after', 'sourceReads', 'input', 'output', 'cached', 'calls', 'target', 'framedTokens', 'alternatives']

// Project explicit, non-payload fields before either transport. IDs and labels
// must already have been made safe for the intended audience by the recorder.
function snapshot(rows) {
  valid(Array.isArray(rows) && rows.length <= 50000)
  const clean = []
  let bytes = 2
  for (const r of rows) {
    valid(r?.version === 1 && word(r.id) && word(r.session) && integer(r.seq) && word(r.op) &&
      word(r.at) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(r.at) &&
      Number.isFinite(Date.parse(r.at)) &&
      ['completed', 'escalate', 'rejected', 'failed'].includes(r.status) &&
      ['dogfood', 'benchmark', 'local', 'synthetic'].includes(r.origin))
    const { version, id, session, seq, at, op, status, origin } = r
    const row = { version, id, session, seq, at, op, status, origin }
    for (const key of ['strategy', 'reason', 'kind', ...flags, ...counters, 'usd', 'ms', 'rereadProbability','errorProbability']) {
      const value = r[key]
      if (value == null) continue
      valid(flags.includes(key) ? typeof value === 'boolean' :
        counters.includes(key) ? integer(value) :
          ['usd','ms','rereadProbability','errorProbability'].includes(key) ? Number.isFinite(value) && value >= 0 : word(value))
      row[key] = value
    }
    valid(!(row.cached > row.input))
    const json = JSON.stringify(row)
    bytes += Buffer.byteLength(json) + 1
    valid(bytes <= 32 * 1024 * 1024)
    clean.push(json)
  }
  return clean
}

function page(data, live) {
  const script = asset('client.js')
  const digest = createHash('sha256').update(script).digest('base64')
  return asset('monitor.html')
    .replace('@@HASH@@', digest)
    .replace('@@CONNECT@@', live ? "'self'" : "'none'")
    .replace('@@LIVE@@', String(live))
    .replace('@@STYLE@@', () => asset('style.css'))
    .replace('@@SCRIPT@@', () => script)
    .replace('@@ROWS@@', () => ('[' + data.join(',') + ']').replaceAll('<', '\\u003c'))
}

export function renderMonitor(rows) {
  return page(snapshot(rows), false)
}

export async function startMonitor({ read, port = 0 } = {}) {
  valid(typeof read === 'function' && integer(port) && port <= 65535)
  const prefix = '/' + randomBytes(24).toString('base64url') + '/'
  const html = page([], true)
  const clients = new Set()
  let latest = [], ready = false, running = false, stopped = false, host, timer
  function notify(stream, type, data) {
    if (stream.destroyed) return
    // A slow tab can reconnect for a fresh snapshot. Never queue older deltas.
    if (stream.writableNeedDrain) return stream.destroy()
    stream.write('event: ' + type + '\ndata: ' + data + '\n\n')
  }
  async function poll() {
    if (running || stopped || !clients.size) return
    running = true
    const unavailable = () => {
      ready = false
      for (const stream of clients) notify(stream, 'unavailable', '{}')
    }
    // A stalled async reader must not leave the UI claiming fresh data.
    // Keep at most one read outstanding, even after the freshness deadline.
    const deadline = setTimeout(unavailable, 5000).unref()
    try {
      const next = snapshot(await read())
      if (stopped || !clients.size) return
      const append = ready && latest.length <= next.length && latest.every((s, i) => s === next[i])
      if (!append || next.length !== latest.length) {
        const payload = '[' + next.slice(append ? latest.length : 0).join(',') + ']'
        for (const stream of clients) notify(stream, append ? 'append' : 'reset', payload)
      }
      latest = next
      ready = true
    } catch {
      unavailable()
    } finally {
      clearTimeout(deadline)
      running = false
    }
  }
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'")
    const origin = req.headers.origin
    if (req.method !== 'GET' || req.headers.host !== host ||
        (origin !== undefined && origin !== 'http://' + host) ||
        ![undefined, 'none', 'same-origin'].includes(req.headers['sec-fetch-site']))
      return res.writeHead(403).end()
    if (req.url === prefix)
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html)
    if (req.url === prefix + 'snapshot.html') {
      if (!ready) return res.writeHead(503).end()
      return res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': 'attachment; filename="synklix-monitor.html"',
      }).end(page(latest, false))
    }
    if (req.url !== prefix + 'events') return res.writeHead(404).end()
    if (clients.size >= 8) return res.writeHead(503).end()
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    res.write('retry: 1500\n\n')
    clients.add(res)
    res.on('close', () => {
      clients.delete(res)
      if (!clients.size) {
        clearInterval(timer)
        timer = undefined
        ready = false
        latest = []
      }
    })
    if (ready) notify(res, 'reset', '[' + latest.join(',') + ']')
    if (!timer) timer = setInterval(poll, 750)
    void poll()
  })
  server.maxConnections = 32
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  host = '127.0.0.1:' + server.address().port
  let closing
  function close() {
    if (closing) return closing
    stopped = true
    clearInterval(timer)
    closing = new Promise((resolve) => server.close(resolve))
    server.closeAllConnections()
    return closing
  }
  return { url: 'http://' + host + prefix, close }
}

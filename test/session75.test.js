import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  createDevSession,
  createFlightRecorder,
  flightReport,
  replayFlight,
  readFlight,
  createAgent,
  verifiedEdit,
} from '../src/agentkit/index.js'

function workspace(t) {
  const temp = mkdtempSync(join(tmpdir(), 'skx-flight-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, 'app'),
    directory = join(temp, 'cache'),
    journal = join(temp, 'flight')
  mkdirSync(root)
  const write = (name, text) => writeFileSync(join(root, name), text)
  write('invoice.js', 'export function invoice(units){return units*2}\n')
  return { temp, repository: { root, directory }, journal, write }
}
const files = [{ path: 'invoice.js', text: 'export const invoice = n => n * 2\n' }]
test('focus, source-free inspection, delivery ranges and one-time verified feedback', () => {
  const d = createDevSession({ files })
  const q = { query: 'invoice', maxTokens: 1000 }
  const a = d.focus(q)
  assert.match(a.text, /invoice/)
  assert(!('text' in d.explain(a.id)))
  a.spans.length = 0
  const b = d.focus({ ...q, base: a.id })
  assert.equal(b.transport, 'append')
  assert.equal(b.tokens, 0)
  const c = d.follow({ id: b.id, all: true })
  assert.equal(c.tokens, 0)
  assert.throws(() => d.review({ id: a.id, success: true }), { code: 'REQUEST' })
  assert.equal(d.review({ id: c.id, success: false, reread: true, verified: true }).correct, false)
  assert.throws(() => d.review({ id: b.id, success: true, verified: true }), { code: 'STALE' })
  const next = d.focus({ query: 'invoice' })
  assert.equal(next.reviews, 1)
  assert(next.budgetChange > 0)
  assert.equal(d.focus({ query: 'invoice', maxTokens: 1 }).status, 'escalate')
  d.close()
  assert.throws(() => d.focus(q), { code: 'CLOSED' })
})
test('unrelated edits preserve exact reads, relevant edits replace old views', (t) => {
  const { repository, write } = workspace(t)
  const d = createDevSession({ repository })
  t.after(() => d.close())
  const a = d.focus({ query: 'invoice', focusPath: 'invoice.js' })
  write('other.js', 'export const newValue=1')
  const b = d.follow({ id: a.id, path: 'invoice.js', start: 1, end: 1 })
  assert.equal(b.tokens, 0)
  assert.equal(b.transport, 'append')
  assert.throws(() => d.review({ id: b.id, verified: true, success: true }), { code: 'STALE' })
  write('invoice.js', 'export function invoice(units){return units*9}\n')
  const c = d.follow({ id: b.id })
  assert.equal(c.transport, 'replace')
  assert.equal(c.reason, 'STALE')
  assert.equal(c.recovered, true)
  assert.match(c.text, /units\*9/)
  assert.doesNotMatch(c.text, /units\*2/)
  assert.throws(() => d.follow({ id: c.id, path: '../outside', start: 1, end: 2 }), { code: 'REQUEST' })
})
test('verified edit retries once with full context, never commits on a failed check', async () => {
  const options = {
    files,
    editPath: 'invoice.js',
    query: 'correct invoice',
    propose: async ({ feedback }) => (feedback ? 'valid' : 'wrong'),
    verify: (candidate) => ({ passed: candidate === 'valid', feedback: 'retry' }),
  }
  const r = await verifiedEdit(options)
  assert.equal(r.candidate, 'valid')
  assert.deepEqual(
    r.attempts.map((x) => x.passed),
    [false, true],
  )
  const fail = await verifiedEdit({ ...options, verify: () => ({ passed: false }) })
  assert.equal(fail.status, 'escalate')
  assert(!('candidate' in fail))
  assert.equal(fail.attempts.length, 2)
})
test('flight journal stays private, tracks costs and failures, caps memory and detects edits', async (t) => {
  const { journal } = workspace(t)
  const f = createFlightRecorder({ directory: journal, limit: 3, rates: { input: 1, hit: 0, output: 2 } })
  const q = { op: 'private-message', query: 'private-message', id: 'sensitive-id' }
  await f.track(q, async () => ({
    text: 'sensitive-response',
    usage: { prompt_tokens: 4, prompt_cache_hit_tokens: 2, completion_tokens: 3 },
  }))
  await assert.rejects(
    f.track({ op: 'more' }, async () => {
      throw Object.assign(Error('sensitive-error'), { code: 'STALE' })
    }),
  )
  f.record({ op: 'tool', status: 'completed', verified: true, correct: false, reason: 'sensitive-reason' })
  f.record({ op: 'repo', status: 'completed' })
  assert.equal(f.stats().dropped, 1)
  f.close()
  const path = join(journal, f.session + '.jsonl')
  const text = readFileSync(path, 'utf8')
  assert.doesNotMatch(text, /private-message|sensitive-/)
  const rows = readFlight(journal, f.session)
  const report = flightReport(rows)
  assert.equal(report.chargedUSD, 0.000008)
  assert.equal(report.failures, 2)
  assert.equal(report.verifiedMisses, 1)
  assert.equal(report.faults.STALE, 1)
  assert.equal(report.providerCalls, 1)
  await assert.rejects(
    replayFlight({
      directory: journal,
      session: f.session,
      provide: () => ({ ...q, id: 'different' }),
      run: () => assert.fail(),
    }),
    { code: 'STALE' },
  )
  writeFileSync(path, text.replace('completed', 'escalate'))
  assert.throws(() => readFlight(journal, f.session), { code: 'FLIGHT' })
  writeFileSync(path, text.trimEnd())
  assert.throws(() => readFlight(journal, f.session), { code: 'FLIGHT' })
})
test('replay remaps both parent and base context and detects changed text', async (t) => {
  const { journal } = workspace(t)
  const f = createFlightRecorder({ directory: journal })
  const a = createDevSession({ files })
  const jobs = [{ op: 'focus', query: 'invoice' }]
  const view = await f.track(jobs[0], a.focus)
  jobs.push({ op: 'follow', id: view.id, all: true }, { ...jobs[0], base: view.id })
  await f.track(jobs[1], a.follow)
  await f.track(jobs[2], a.focus)
  f.close()
  a.close()
  const b = createDevSession({ files })
  const config = {
    directory: journal,
    session: f.session,
    provide: (r) => jobs[r.seq - 1],
    run: (q) => b[q.op](q),
  }
  const replay = await replayFlight(config)
  assert.deepEqual(
    replay.map((x) => x.match),
    [true, true, true],
  )
  await assert.rejects(
    replayFlight({ ...config, provide: (r) => (r.seq === 1 ? undefined : jobs[r.seq - 1]) }),
    { code: 'STALE' },
  )
  const changed = await replayFlight({ ...config, run: () => ({ text: 'changed', id: 'new' }) })
  assert.equal(changed[0].match, false)
  b.close()
})
test('agent exposes focus only in a repository and learning only with host consent', async (t) => {
  const { repository, temp } = workspace(t)
  const recorder = createFlightRecorder()
  const agent = createAgent({ repository, directory: join(temp, 'mem'), recorder })
  t.after(async () => {
    await agent.close()
    recorder.close()
  })
  const view = await agent.run({ op: 'focus', query: 'invoice' })
  assert.equal(view.status, 'compiled')
  const inspect = await agent.run({ op: 'inspect-focus', id: view.id })
  assert(!('text' in inspect))
  await assert.rejects(agent.run({ op: 'review-focus', id: view.id, success: true, verified: true }), {
    code: 'POLICY',
  })
  assert.equal(flightReport(recorder.rows()).viewTokens, view.tokens)
})
test('CLI flight logging is explicit and produces a verified offline report', (t) => {
  const { repository, journal, temp } = workspace(t)
  const run = (cmd, args) =>
    execFileSync(process.execPath, [resolve(cmd), ...args], {
      cwd: repository.root,
      encoding: 'utf8',
      env: { ...process.env, HOME: temp },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  const q = ['--here', '--ask=invoice', '--focus']
  assert.match(JSON.parse(run('agent.js', q)).text, /invoice/)
  assert(!readdirSync(temp).includes('flight'))
  assert.match(JSON.parse(run('agent.js', [...q, '--graph-cache', '--flight=' + journal])).text, /invoice/)
  const session = readdirSync(journal)
    .find((x) => x.endsWith('.jsonl'))
    .split('.')[0]
  const output = join(temp, 'report.html')
  assert.equal(JSON.parse(run('flight.js', [journal, session, output])).events, 1)
  assert.doesNotMatch(readFileSync(output, 'utf8'), /invoice/)
})
test('gateway recording excludes upstream payloads and tool arguments', (t) => {
  const { journal } = workspace(t)
  const input =
    [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'demo_logs', arguments: { query: 'private-marker' } } },
    ]
      .map((x) => JSON.stringify({ jsonrpc: '2.0', ...x }))
      .join('\n') + '\n'
  const body = execFileSync(process.execPath, ['gateway.js', '--flight=' + journal, '--demo'], {
    input,
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  assert.match(body, /queue timeout/)
  const logFile = readdirSync(journal).find((x) => x.endsWith('.jsonl'))
  const rows = readFlight(journal, logFile.split('.')[0])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].op, 'tool')
  assert(rows[0].after > 0)
  assert.doesNotMatch(JSON.stringify(rows), /queue timeout|private-marker|demo_logs/)
})
test('patch repair respects its cap and retries a malformed edit using complete files', async () => {
  const input = [...files, { path: 'policy.js', text: 'export const fee=3\n' }]
  const result = await verifiedEdit({
    files: input,
    mode: 'patch',
    query: 'invoice',
    editPath: 'invoice.js',
    propose: async ({ context, feedback }) => {
      if (feedback) assert.match(context, /fee=3/)
      return feedback ? 'approved' : 'malformed'
    },
    verify: (code) => ({ passed: code === 'approved', feedback: 'invalid' }),
  })
  assert.equal(result.verified, true)
  assert.equal(result.attempts.length, 2)
  const blocked = await verifiedEdit({
    files: input,
    mode: 'full',
    hardMaxTokens: 1,
    editPath: 'invoice.js',
    query: 'invoice',
    propose: () => assert.fail(),
    verify: () => assert.fail(),
  })
  assert.equal(blocked.status, 'escalate')
})

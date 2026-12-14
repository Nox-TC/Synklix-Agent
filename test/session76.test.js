import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  createCodingTeam,
  createGuardedSelector,
  createFlightRecorder,
  readFlight,
  buildCodeGraph,
  fullContext,
  agentConfig,
} from '../src/agentkit/index.js'
import { createSelector76 } from '../src/session76/select.js'
function workspace(t) {
  const base = mkdtempSync(join(tmpdir(), 'skx-team-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'source'),
    directory = join(base, 'index')
  mkdirSync(root)
  const path = 'basket.js'
  writeFileSync(join(root, path), 'export const total = items => items.length\n')
  return { repository: { root, directory }, path, base }
}
test('team shares a selection but never assumes another client has seen its text', async (t) => {
  const { repository, path } = workspace(t),
    recorder = createFlightRecorder()
  const team = createCodingTeam({ repository, recorder })
  t.after(() => {
    team.close()
    recorder.close()
  })
  const a = team.connect(),
    b = team.connect()
  const q = { op: 'select-source', query: 'Where is total defined?' }
  const first = await a.run(q)
  assert.match(first.text, /items.length/)
  const prior = await a.run({ ...q, base: first.id })
  assert.equal(prior.text, first.text)
  await a.run({ op: 'ack-source', id: first.id })
  const delta = await a.run({ ...q, base: first.id })
  assert.equal(delta.transport, 'append')
  assert.equal(delta.tokens, 0)
  const separate = await b.run({ ...q, query: 'Show the declaration of total' })
  assert.equal(separate.text, first.text)
  assert.equal(separate.cacheHit, true)
  await assert.rejects(b.run({ op: 'ack-source', id: first.id }), { code: 'STALE' })
  writeFileSync(join(repository.root, path), 'export const total = items => items.size\n')
  const changed = await a.run({ ...q, base: first.id })
  assert.equal(changed.transport, 'replace')
  assert.match(changed.text, /items.size/)
  assert.equal(changed.cacheHit, false)
  assert(team.analysis().findings.some((x) => x.type === 'repeated-requests'))
  a.close()
  await assert.rejects(a.run(q), { code: 'CLOSED' })
})
test('unseen lines respect budgets, input scope and explicit delivery', async (t) => {
  const { repository, path } = workspace(t),
    team = createCodingTeam({ repository })
  t.after(() => team.close())
  const a = team.connect(),
    q = { op: 'read-source', path, start: 1, end: 1 }
  const blocked = await a.run({ ...q, maxTokens: 1 })
  assert.equal(blocked.status, 'escalate')
  assert(!blocked.text)
  const read = await a.run(q)
  assert.equal(team.stats().graphBuilds, 0)
  await a.run({ op: 'ack-source', id: read.id })
  assert.equal((await a.run({ ...q, base: read.id })).tokens, 0)
  await assert.rejects(a.run({ ...q, path: '../out' }))
  await assert.rejects(a.run({ op: 'select-source', query: 'total', root: '/' }))
})
test('guarded mode protects gaps and repairs and never exceeds a cap', () => {
  const select = createGuardedSelector()
  const huge = Array.from({ length: 120 }, (_, i) => 'export const item' + i + ' = ' + 10 * i).join('\n')
  for (const q of [
    { query: 'Fix a defect at line 26' },
    { query: 'show total', editPath: 'items.js' },
    { query: 'complete the missing line' },
    { query: 'What belongs in the blank?', marker: true },
  ]) {
    const files = [{ path: 'items.js', text: huge + (q.marker ? '\n// MISSING_LINE\n' : '') }]
    const graph = buildCodeGraph(files)
    const view = select(files, graph, q)
    assert.equal(view.protected, true)
    assert.equal(view.text, fullContext(files))
    const blocked = select(files, graph, { ...q, maxTokens: 55 })
    assert.equal(blocked.status, 'escalate')
    assert.equal(blocked.tokens, 0)
  }
})
test('adaptive selection keeps a declaration, supports explicit ranges and broad escalation', () => {
  const files = [
    {
      path: 'm.js',
      text: Array.from({ length: 120 }, (_, i) => 'export function entry' + i + '(){return ' + i + '}').join(
        '\n',
      ),
    },
  ]
  const graph = buildCodeGraph(files)
  const select = createSelector76()
  const v = select(files, graph, { query: 'Where is entry67 defined?', maxTokens: 160 })
  assert.match(v.text, /function entry67\(/)
  assert(v.tokens <= 160 && v.tokens < v.fullTokens)
  assert(v.rereadProbability >= 0 && v.rereadProbability <= 1)
  const at = select(files, graph, { query: 'What is on line 73?', maxTokens: 160 })
  assert.match(at.text, /entry72\(/)
  assert.equal(select(files, graph, { query: 'Give all files', maxTokens: 50 }).status, 'escalate')
  assert.throws(() => select(files, graph, { query: ' ', maxTokens: 10 }))
  assert.throws(() => select(files, graph, { query: 'entry67', maxTokens: -1 }))
})
test('Codex configuration is output only and live MCP calls emit private diagnostics', (t) => {
  const { repository, base } = workspace(t)
  const flight = join(base, 'logs')
  const config = agentConfig('codex', { repository, flight, diagnose: true, persistGraph: true })
  assert.match(config, /--graph-cache/)
  assert.match(config, /--flight=/)
  assert.match(config, /--diagnose/)
  assert(!readdirSync(base).includes('logs'))
  const input =
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'synklix',
        arguments: { op: 'select-source', request: { query: 'Where is total defined?' } },
      },
    }) + '\n'
  const res = spawnSync(
    process.execPath,
    [resolve('agent.js'), '--here', '--mcp', '--diagnose', '--flight=' + flight],
    { cwd: repository.root, input, encoding: 'utf8', env: { ...process.env, HOME: base }, timeout: 30000 },
  )
  assert.equal(res.status, 0, res.stderr)
  const answer = JSON.parse(JSON.parse(res.stdout).result.content[0].text)
  assert.match(answer.text, /items.length/)
  assert.equal(answer.objective, undefined)
  const analysis = JSON.parse(res.stderr.trim().split('\n').at(-1)).analysis
  assert.equal(analysis.events, 1)
  const rows = readFlight(
    flight,
    readdirSync(flight)
      .find((x) => x.endsWith('.jsonl'))
      .split('.')[0],
  )
  assert.equal(rows[0].op, 'select-source')
  assert.doesNotMatch(JSON.stringify(rows), /items.length|Where is total/)
})

test('guarded mode protects inline masked statements and keeps the completion kind', () => {
  const select = createGuardedSelector()
  const base = Array.from({ length: 120 }, (_, i) => 'export const item' + i + ' = ' + i).join('\n')
  for (const marker of ['export const x = FILL_HERE', 'export const y = <|mask|>', 'export const z = <|mask']) {
    const files = [{ path: 'items.js', text: base + '\n' + marker + '\n' }]
    const graph = buildCodeGraph(files)
    const full = select(files, graph, { query: 'What belongs here?' })
    assert.equal(full.protected, true)
    assert.equal(full.kind, 'completion')
    assert.equal(full.text, fullContext(files))
    const blocked = select(files, graph, { query: 'What belongs here?', maxTokens: 120 })
    assert.equal(blocked.status, 'escalate')
    assert.equal(blocked.tokens, 0)
  }
})

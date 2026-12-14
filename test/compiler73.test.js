import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import {
  createContextCompiler,
  applyDelta,
  fullContext,
  buildCodeGraph,
  selectContext,
} from '../src/compiler73/index.js'
import { createBackgroundAgent } from 'synklix-agent'
const pad = '// irrelevant values\n'.repeat(140)
const files = (n = 3) => [
  {
    path: 'f.ts',
    text:
      pad + "import { fee } from './rate'\nexport function checkout(n:number) { return n-fee(n) }\n" + pad,
  },
  { path: 'rate.ts', text: pad + 'export function fee(n:number) { return n*' + n + ' }\n' + pad },
  { path: 'extra.ts', text: pad + 'export function other(){ return 1 }\n' + pad },
]
const query = 'Where does checkout apply its fee?'
function temporary(t) {
  const base = mkdtempSync(join(tmpdir(), 'skx-compiler-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'src'),
    directory = join(base, 'memory')
  mkdirSync(root)
  for (const f of files()) writeFileSync(join(root, f.path), f.text)
  return { root, directory }
}
test('source context has exact graph evidence, immutable inputs and stable revisions', (t) => {
  const source = files(),
    c = createContextCompiler({ files: source })
  t.after(() => c.close())
  const graph = c.graph()
  const selection = selectContext(source, buildCodeGraph(source), { query })
  graph.symbols.length = 0
  source[0].text = 'edited'
  const r = c.compile({ query })
  assert.equal(r.text, selection.text)
  assert.equal(r.mode, 'focused')
  assert(r.text.includes('n*3'))
  assert(!r.text.includes('other()'))
  assert.equal(c.expand(r.id).text, fullContext(files()))
  assert.equal(c.inspect({ name: 'checkout' }).matched, 1)
  assert.equal(c.stats().builds, 1)
  assert.throws(() => c.observe(r.id), { code: 'COMPILER' })
  c.close()
  assert.throws(() => c.graph(), { code: 'CLOSED' })
})
test('changed sources invalidate full reads but permit explicitly referenced previous delta bases', (t) => {
  const source = [{ path: 'a.js', text: 'export const version=1\r\n' + pad }]
  const c = createContextCompiler({ files: source })
  t.after(() => c.close())
  const prior = c.compile({ query: '??' })
  c.replace([{ path: 'a.js', text: source[0].text.replace('version=1', 'version=2') }])
  assert.throws(() => c.expand(prior.id), { code: 'STALE' })
  const next = c.compile({ query: '??', base: prior.id })
  assert.equal(next.transport, 'delta')
  assert.equal(applyDelta(prior.text, next.text), c.expand(next.id).text)
  assert.throws(() => applyDelta('different', next.text), { code: 'STALE' })
  assert(next.tokens < next.snapshotTokens)
  for (let i = 0; i < 16; i++) c.compile({ query: '??' })
  assert.throws(() => c.compile({ query: '??', base: prior.id }), { code: 'STALE' })
})
test('hard budgets stop fallback, and escalation never invokes the host', async (t) => {
  const c = createContextCompiler({ files: files(), hardMaxTokens: 200 })
  t.after(() => c.close())
  let count = 0
  const ask = async () => {
    count++
    return { needsFull: true }
  }
  assert.equal((await c.answer({ query: '??' }, ask)).status, 'escalate')
  assert.equal(count, 0)
  const r = await c.answer({ query }, ask)
  assert.equal(r.status, 'escalate')
  assert.equal(r.attempts.length, 1)
  assert.equal(count, 1)
  assert.throws(() => c.compile({ query, hardMaxTokens: 201 }))
})
test('a single controlled expansion is charged and never creates a verified answer', async (t) => {
  const c = createContextCompiler({ files: files() })
  t.after(() => c.close())
  const r = await c.answer({ query }, async ({ text, mode }) => ({
    needsFull: mode === 'focused',
    answer: text,
    usage: { calls: 1 },
  }))
  assert.deepEqual(
    r.attempts.map((x) => x.mode),
    ['focused', 'full'],
  )
  assert.equal(r.answer, fullContext(files()))
  assert.equal(r.verified, false)
  const m = await c.answer({ query }, async () => ({ needsFull: true }))
  assert.equal(m.attempts.length, 2)
  assert.equal(m.status, 'escalate')
})
test('private repository snapshots detect changes and restore memory in a new worker', async (t) => {
  const repository = temporary(t)
  let w = createBackgroundAgent({ repository, project: 'sales', rememberContext: true })
  try {
    const first = await w.run({ op: 'compile-context', query })
    await w.run({ op: 'context-used', id: first.id })
    await w.run({ op: 'compile-context', query })
    const stats = (await w.run({ op: 'stats' })).compiler
    assert.equal(stats.builds, 1)
    assert.equal(stats.reads, 3)
    writeFileSync(join(repository.root, 'rate.ts'), files(12)[1].text)
    await assert.rejects(w.run({ op: 'expand-context', id: first.id }), { code: 'STALE' })
    assert.equal((await w.run({ op: 'stats' })).compiler.reads, 4)
    assert((await w.run({ op: 'compile-context', query })).text.includes('n*12'))
  } finally {
    await w.close()
  }
  w = createBackgroundAgent({ repository, project: 'sales', rememberContext: true })
  try {
    const suggestions = await w.run({ op: 'context-predict', paths: ['f.ts'] })
    assert(suggestions.some((x) => x.path === 'rate.ts' && x.together > 0))
  } finally {
    await w.close()
  }
})
test('agent MCP scopes graph reads and rejects observation in read-only mode', (t) => {
  const { root, directory } = temporary(t)
  const queries = [
    { op: 'compile-context', request: { query } },
    { op: 'context-graph', request: { name: 'checkout' } },
    { op: 'context-used', request: { id: 'x' } },
  ]
  const input =
    queries
      .map((args, id) =>
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'synklix', arguments: args },
        }),
      )
      .join('\n') + '\n'
  const result = execFileSync(
    process.execPath,
    ['agent.js', '--mcp', '--root=' + root, '--index=' + directory],
    { input, encoding: 'utf8' },
  )
    .trim()
    .split('\n')
    .map((r) => JSON.parse(r).result)
  assert(JSON.parse(result[0].content[0].text).text.includes('checkout'))
  assert.equal(JSON.parse(result[1].content[0].text).matched, 1)
  assert(result[2].isError)
})

test('inspection results cannot mutate the session graph', (t) => {
  const c = createContextCompiler({ files: files() })
  t.after(() => c.close())
  const hit = c.inspect({ name: 'checkout' }).symbols[0]
  const start = hit.start
  hit.start = 999
  assert.equal(c.graph().symbols.find((s) => s.id === hit.id).start, start)
  assert.doesNotThrow(() => c.compile({ query }))
})

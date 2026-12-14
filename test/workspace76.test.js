import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { lineMap, render } from '../src/compiler74/transport.js'
import { createFastIndex } from '../src/index75/index.js'
import { createWorkspace } from '../src/workspace76/index.js'
import { createGuardedSelector } from '../src/session76/guard.js'

function fixture(t, options = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'workspace76-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = join(tmp, 'project')
  mkdirSync(root)
  const write = (name, body) => writeFileSync(join(root, name), body)
  write(
    'billing.js',
    'import { round } from "./money.js"\nexport function calculateTotal(n) {\n  return round(n * 2)\n}\n',
  )
  write('money.js', 'export function round(n) {\n  return Math.round(n)\n}\n')
  write('notes.md', '# Notes\n')
  const repository = { root, directory: join(tmp, 'cache') }
  const workspace = createWorkspace({ repository, ...options })
  t.after(() => workspace.close())
  return { workspace, repository, write }
}
const request = { query: 'Where is calculateTotal defined?', maxTokens: 200 }
function declaration(files, graph) {
  const { path, start, end } = graph.symbols.find((s) => s.name === 'calculateTotal')
  const spans = [{ path, start, end }]
  return { id: 'selection', mode: 'focused', spans, text: render(lineMap(files), spans) }
}

test('literal read defers graph work and leaves the full index equivalent to 7.5', (t) => {
  const { workspace, repository } = fixture(t)
  const agent = workspace.agent()
  const view = agent.read({ path: 'billing.js', start: 2, end: 4, maxTokens: 80 })
  assert.match(view.text, /calculateTotal/)
  assert.equal(view.complete, true)
  assert.equal(workspace.stats().graphBuilds, 0)
  const graphFree = workspace.snapshot({ graph: false })
  assert.equal(graphFree.graph, undefined)
  assert.equal(graphFree.stats.sourceReads, 0)
  const eager = createFastIndex({ repository })
  try {
    const graph = eager.snapshot()
    const resolved = workspace.snapshot()
    assert.deepEqual(resolved.graph, graph.graph)
    assert.deepEqual(resolved.files, graph.files)
    assert.equal(resolved.stats.graphBuilds, 1)
    resolved.graph.symbols.length = 0
    resolved.files[0].text = 'wrong'
    assert.deepEqual(workspace.snapshot().graph, graph.graph)
    assert.deepEqual(workspace.snapshot().files, graph.files)
  } finally {
    eager.close()
  }
})

test('lazy reopen loads the opt-in graph from disk only when requested', (t) => {
  const { workspace, repository, write } = fixture(t, { persistGraph: true })
  const saved = workspace.snapshot()
  assert.equal(saved.stats.graphWrites, 1)
  workspace.close()

  const reopened = createWorkspace({ repository, persistGraph: true })
  t.after(() => reopened.close())
  reopened.agent().read({ path: 'billing.js', start: 1, end: 2 })
  assert.equal(reopened.stats().graphCacheHits, 0)
  const graph = reopened.snapshot()
  assert.equal(graph.stats.graphRoute, 'disk')
  assert.equal(graph.stats.graphBuilds, 0)
  assert.deepEqual(graph.graph, saved.graph)

  write('billing.js', 'export function calculateTotal(n) { return n * 9 }\n')
  const edited = reopened.snapshot()
  assert.equal(edited.stats.graphRoute, 'built')
  assert.notEqual(edited.revision, graph.revision)
})

test('trusted equivalent declaration requests share results only in the same selector and revision', (t) => {
  const { workspace, write } = fixture(t)
  const a = workspace.agent(),
    b = workspace.agent()
  const first = a.select(request, declaration)
  const alternate = { ...request, query: 'Show the declaration of `calculateTotal`.' }
  first.spans[0].end += 10
  const hit = b.select(alternate, declaration)
  assert.equal(hit.cacheHit, true)
  assert.equal(hit.transport, 'text')
  assert.equal(hit.id, undefined)
  assert.notEqual(hit.deliveryId, first.deliveryId)
  assert.equal(hit.spans[0].end, 4)
  assert.equal(workspace.stats().semanticHits, 1)
  assert.equal(b.select(request, declaration).cacheHit, true)
  assert.equal(workspace.stats().exactHits, 1)
  assert.equal(b.select(request, (...args) => declaration(...args)).cacheHit, false)
  assert.equal(b.select(request, declaration, { cache: false }).cacheHit, false)
  write('billing.js', 'export function calculateTotal(n) { return n * 9 }\n')
  const edited = a.select({ ...alternate, base: first.deliveryId }, declaration)
  assert.equal(edited.cacheHit, false)
  assert.equal(edited.transport, 'replace')
  assert.match(edited.text, /n \* 9/)
})

test('ambiguity, changed constraints and incomplete declarations prevent semantic reuse', (t) => {
  const { workspace, write } = fixture(t)
  const a = workspace.agent(),
    b = workspace.agent()
  const alternate = { ...request, query: 'Show the definition of calculateTotal.' }
  write('alternate.js', 'export function calculateTotal(n) { return n }\n')
  a.select(request, declaration)
  assert.equal(b.select(alternate, declaration).cacheHit, false)
  assert.equal(b.select({ ...request, maxTokens: request.maxTokens - 1 }, declaration).cacheHit, false)
  const partial = (files, graph) => {
    const view = declaration(files, graph)
    const spans = [{ ...view.spans[0], end: view.spans[0].start }]
    return { ...view, text: render(lineMap(files), spans), spans }
  }
  a.select({ ...request, focusPath: 'billing.js' }, partial)
  assert.equal(b.select({ ...alternate, focusPath: 'billing.js' }, partial).cacheHit, false)
})

test('deduplicate only acknowledged source in the same lane and revision', (t) => {
  const { workspace, write } = fixture(t)
  const a = workspace.agent(),
    b = workspace.agent()
  const first = a.select(request, declaration)
  const query = { ...request, base: first.deliveryId }
  assert.deepEqual(a.select(query, declaration).spans, first.spans)
  assert.equal(a.select(query, declaration).transport, 'text')
  assert.throws(() => b.acknowledge(first.deliveryId), { code: 'STALE' })
  assert.throws(() => b.select(query, declaration), { code: 'STALE' })
  a.acknowledge(first.deliveryId)
  const repeat = a.select(query, declaration)
  assert.equal(repeat.transport, 'append')
  assert.equal(repeat.tokens, 0)
  assert.equal(repeat.complete, true)
  assert.equal(workspace.stats().deltaTokensSaved, first.tokens)
  a.acknowledge(repeat.deliveryId)
  const next = a.follow({
    base: repeat.deliveryId,
    path: 'billing.js',
    start: 1,
    end: 4,
    maxTokens: 80,
  })
  assert.equal(next.transport, 'append')
  assert.deepEqual(next.spans, [{ path: 'billing.js', start: 1, end: 1 }])
  assert.doesNotMatch(next.text, /calculateTotal/)
  write('notes.md', '# New notes\n')
  assert.throws(() => a.follow({ base: repeat.deliveryId, all: true }), { code: 'STALE' })
})

test('range budget never acknowledges source outside emitted ranges', (t) => {
  const { workspace } = fixture(t, { encoding: (text) => text.length, hardMaxTokens: 120 })
  const a = workspace.agent()
  const first = a.read({ path: 'billing.js', start: 1, end: 4, maxTokens: 55 })
  assert.equal(first.complete, false)
  assert.equal(first.spans[0].end, 1)
  assert(first.tokens <= 55)
  a.acknowledge(first.deliveryId)
  const second = a.follow({ base: first.deliveryId, path: 'billing.js', start: 1, end: 4, maxTokens: 120 })
  assert.deepEqual(second.spans, [{ path: 'billing.js', start: 2, end: 4 }])
  assert.equal(second.complete, true)
  assert.throws(() => a.read({ path: '../billing.js', start: 1, end: 2 }), { code: 'REQUEST' })
  const blocked = a.read({ path: 'billing.js', start: 1, end: 4, maxTokens: 1 })
  assert.equal(blocked.status, 'escalate')
  assert.equal(blocked.tokens, 0)
  const oversized = a.select({ ...request, maxTokens: 1 }, declaration)
  assert.equal(oversized.status, 'escalate')
  assert.equal(oversized.text, '')
})

test('invented source or unsupported formatting never advances context', (t) => {
  const { workspace } = fixture(t)
  const a = workspace.agent()
  const selector = (files, graph) => ({ ...declaration(files, graph), text: 'Host selector test' })
  const view = a.select(request, selector)
  assert.deepEqual(view.spans, [])
  a.acknowledge(view.deliveryId)
  assert.equal(a.select({ ...request, base: view.deliveryId }, selector).cacheHit, false)
  const repeat = a.follow({ base: view.deliveryId, path: 'billing.js', start: 2, end: 4 })
  assert.match(repeat.text, /calculateTotal/)
  assert.deepEqual(repeat.spans, [{ path: 'billing.js', start: 2, end: 4 }])
})

test('prediction warms related line tables for both agents, while response content stays scoped', (t) => {
  const { workspace } = fixture(t)
  const a = workspace.agent(),
    b = workspace.agent()
  const view = a.select(request, declaration, { prefetch: true })
  assert.deepEqual(view.prefetched, ['money.js'])
  assert.doesNotMatch(view.text, /function round/)
  assert.equal(workspace.stats().prefetchPlanned, 1)
  const read = b.read({ path: 'money.js', start: 1, end: 3 })
  assert.match(read.text, /function round/)
  assert.equal(workspace.stats().prefetchUsed, 1)
  assert.equal(read.sourceReads, 0)
  workspace.close()
  assert.throws(() => b.acknowledge(read.deliveryId), { code: 'CLOSED' })
})

test('source order is preserved in spans, cache and acknowledged deltas', (t) => {
  const { workspace, repository } = fixture(t)
  mkdirSync(join(repository.root, 'docs'))
  writeFileSync(join(repository.root, 'docs', 'guide.md'), 'alpha line\nbeta line\n')
  writeFileSync(join(repository.root, 'docs.md'), 'gamma line\ndelta line\n')
  const select = createGuardedSelector()
  const a = workspace.agent()
  const first = a.select({ query: 'Show all files' }, select)
  assert.deepEqual(
    [...first.text.matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]),
    first.spans.map((s) => s.path),
  )
  a.acknowledge(first.deliveryId)
  const second = a.select({ query: 'Show all files', base: first.deliveryId }, select)
  assert.equal(second.transport, 'append')
  assert.equal(second.tokens, 0)
  const all = a.follow({ base: first.deliveryId, all: true })
  assert.equal(all.transport, 'append')
  assert.equal(all.tokens, 0)
  assert.equal(all.complete, true)
  assert.deepEqual(all.spans, [])
})

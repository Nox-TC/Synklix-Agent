import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContextMemory, packDelta, applyDelta } from '../src/memory73/index.js'
import { buildCodeGraph } from '../src/graph73/index.js'
import { meter } from '../src/v6/codec.js'
import { sha256 } from '../src/store/sync.js'

const options = { encoding: (text) => Buffer.byteLength(text) }
const previous = Array.from(
  { length: 300 },
  (_, i) => 'export const price' + i + ' = ' + i * 2 + ' // 🌍',
).join('\r\n')
const current = previous
  .replace('price2 = 4', 'price2 = 100')
  .replace('price52 = 104', 'price52 = 5')
  .replace('🌍\r\nexport const price255', '🌐\r\nexport const price255')

test('multi-edit packet is cheaper than full frame, preserving exact CRLF and Unicode', () => {
  const delta = packDelta(previous, current)
  assert.equal(delta.mode, 'delta')
  assert.equal(delta.edits, 3)
  assert.ok(delta.tokens < delta.fullTokens)
  const count = meter()
  assert.equal(count(delta.text), delta.tokens)
  assert.equal(delta.base, sha256(previous))
  assert.equal(delta.target, sha256(current))
  assert.equal(applyDelta(previous, delta.text), current)
  assert.equal(applyDelta(current, packDelta(current, previous).text), previous)
})

test('full fallback, empty initial base and custom budgets', () => {
  const first = packDelta(undefined, '', options)
  assert.equal(first.mode, 'full')
  assert.equal(first.base, null)
  assert.equal(applyDelta(undefined, first.text), '')
  assert.throws(() => applyDelta('', first.text), { code: 'STALE' })
  const next = packDelta('abc', 'q', options)
  assert.equal(next.mode, 'full')
  assert.equal(next.fullTokens, next.tokens)
  assert.equal(applyDelta('abc', next.text), 'q')
  assert.throws(() => applyDelta('def', next.text), { code: 'STALE' })
  assert.throws(() => packDelta('abc', 'q', { ...options, maxTokens: next.tokens - 1 }), { code: 'BUDGET' })
  const same = packDelta(previous, previous, options)
  assert.equal(same.mode, 'delta')
  assert.equal(same.edits, 0)
  assert.equal(applyDelta(previous, same.text), previous)
})

test('rejects stale, corrupt, malformed and split-surrogate edits', () => {
  const packet = packDelta(previous, current, options).text
  assert.throws(() => applyDelta(current, packet), { code: 'STALE' })
  const frame = JSON.parse(packet)
  frame[3][0][2] = 'corrupt'
  assert.throws(() => applyDelta(previous, JSON.stringify(frame)), { code: 'DIGEST' })
  const split = previous.indexOf('🌍') + 1
  for (const edit of [
    [-1, 0, 'x'],
    [1.2, 0, 'x'],
    [1, previous.length, ''],
    [0, 0, ''],
    [split, 1, 'x'],
    [0, 1, '\udfff'],
  ]) {
    frame[3] = [edit]
    assert.throws(() => applyDelta(previous, JSON.stringify(frame)), { code: 'DELTA' })
  }
  assert.throws(() => applyDelta(undefined, 'oops'), { code: 'DELTA' })
  assert.throws(() => packDelta(undefined, '\udfff', options), { code: 'DELTA' })
  assert.throws(() => packDelta('', 'x'.repeat(1048577), options), { code: 'DELTA' })
})

test('fuzz repeated lines, insertion, deletion and arbitrary line endings', () => {
  const tokens = ['😁', '🌐', '\r', '\n', '\r\n', 'the', '\u0000', '🇧🇷', 'a', '\u0301', '☕', '🌍', '💪', '0']
  let seed = 9039
  const rand = (n) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n
  for (let i = 0; i < 200; i++) {
    const parts = Array.from({ length: 125 }, () => tokens[rand(tokens.length)])
    const before = parts.join('')
    for (let j = 0; j < 10; j++) parts.splice(rand(parts.length), rand(5), tokens[rand(tokens.length)])
    const after = parts.join('')
    const packet = packDelta(before, after, options)
    assert.equal(applyDelta(before, packet.text), after)
    assert.ok(packet.tokens <= packet.fullTokens)
  }
})

const paths = ['private-widget.js', 'adapter.js', 'suite.test.js', 'elsewhere.js']
const graph = buildCodeGraph([
  { path: paths[0], text: "import { read } from './adapter.js'; export function run(){return read()}" },
  { path: paths[1], text: 'export function read(){ return 1 }' },
  { path: paths[2], text: 'export const ok=true' },
  { path: paths[3], text: '' },
])
const seed = [paths[0]]
const query = { paths: seed, graph }
function setup(t, options) {
  const m = createContextMemory(options)
  t.after(() => m.close())
  return m
}
test('uses current code graph in both directions and ignores unresolved names', (t) => {
  const m = setup(t)
  const result = m.predict(query)
  assert.deepEqual(
    result.map((s) => s.path),
    [paths[1]],
  )
  assert.equal(result[0].neighbor, true)
  assert.deepEqual(
    m.predict({ paths: [paths[1]], graph }).map((s) => s.path),
    seed,
  )
  assert.deepEqual(m.predict({ paths: seed, graph: { ...graph, edges: [] } }), [])
  assert.deepEqual(m.predict({ paths: ['removed.js'], graph }), [])
})

test('project isolation, persistence, fresh graph filtering, private database and closed state', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'memory73-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const options = { directory, project: 'secret-project-name' }
  const m = setup(t, options)
  for (let i = 0; i < 3; i++) {
    m.observe([...seed, ...seed, paths[2]])
    m.observe([paths[3]])
  }
  const known = m.predict(query)
  assert.equal(known[0].path, paths[2])
  assert.equal(known[0].together, 3)
  assert.equal(known[1].next, 3)
  m.close()
  assert.throws(() => m.predict(query), { code: 'CLOSED' })
  const reopened = setup(t, options)
  assert.deepEqual(reopened.predict(query), known)
  const other = setup(t, { directory, project: 'another' })
  assert.deepEqual(
    other.predict(query).map((s) => s.path),
    [paths[1]],
  )
  const removed = { ...graph, symbols: graph.symbols.filter((s) => s.path !== paths[2]) }
  assert.ok(!reopened.predict({ paths: seed, graph: removed }).some((s) => s.path === paths[2]))
  for (const name of readdirSync(join(directory, '.memory73'))) {
    const file = join(directory, '.memory73', name),
      bytes = readFileSync(file)
    for (const s of [...paths, options.project, sha256(paths[0])]) assert.ok(!bytes.includes(s))
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0)
  }
})

test('rejects invalid visits and enforces a 128-job window', (t) => {
  const m = setup(t)
  for (const paths of [[], ['../x'], ['/secret'], ['C:\\User'], ['a\nb'], Array(257).fill('a')])
    assert.throws(() => m.observe(paths), { code: 'MEMORY' })
  m.observe([paths[0], paths[2]])
  for (let i = 0; i < 128; i++) m.observe([paths[3]])
  assert.deepEqual(
    m.predict(query).map((s) => s.path),
    [paths[1]],
  )
  assert.equal(m.predict({ graph, limit: 1 })[0].visits, 128)
  assert.throws(() => m.predict({ ...query, limit: 0 }), { code: 'MEMORY' })
})

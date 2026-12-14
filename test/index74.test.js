import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
  symlinkSync,
} from 'node:fs'
import { createIndex } from '../src/index74/index.js'
import { available, lexical, candidate, normalize, sizeFor } from '../src/index74/lexical.js'

function setup(t) {
  const temp = mkdtempSync(join(tmpdir(), 'index74-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, 'app'),
    directory = join(temp, 'cache')
  mkdirSync(root)
  const file = (path) => join(root, path)
  const write = (path, text) => writeFileSync(file(path), text)
  const open = (options = {}) => {
    const index = createIndex({ repository: { root, directory }, backend: 'js', ...options })
    t.after(() => index.close())
    return index
  }
  return { open, write, file, directory }
}

test('reuses unchanged lexical entries, isolates snapshots and rebuilds after a corrupt cache', (t) => {
  const { open, write, directory } = setup(t)
  write('calculator.js', 'export function calculatePrice(){return 42}')
  write('sample.md', '## Example')
  const idx = open()
  const cold = idx.snapshot()
  assert.equal(cold.stats.sourceReads, 2)
  assert.equal(cold.stats.indexed, 2)
  cold.files[0].text = 'wrong'
  cold.graph.symbols.length = 0
  const warm = idx.snapshot()
  assert.equal(warm.stats.graphBuilds, 1)
  assert.equal(warm.stats.sourceReads, 0)
  assert.equal(warm.stats.indexed, 0)
  assert.ok(warm.graph.symbols.some((s) => s.name === 'calculatePrice'))
  assert.match(warm.files[0].text, /calculatePrice/)
  idx.close()
  assert.throws(() => idx.snapshot(), { code: 'CLOSED' })
  const other = open()
  assert.equal(other.snapshot().stats.indexed, 0)
  assert.equal(other.stats().sourceReads, 2)
  other.close()
  const dir = join(directory, '.repo72')
  assert.equal(readdirSync(dir).length, 2)
  for (const name of readdirSync(dir)) {
    const target = join(dir, name)
    assert.equal(statSync(target).mode & 0o777, 0o600)
    const raw = readFileSync(target, 'utf8')
    for (const str of ['calculator.js', 'export function', 'calculatePrice']) assert.ok(!raw.includes(str))
    writeFileSync(target, 'broken')
  }
  assert.equal(open().snapshot().stats.indexed, 2)
})

test('same-length changes, additions, movement, removals and exclusions invalidate automatically', (t) => {
  const { open, write, file } = setup(t)
  write('a.js', 'const oldName = 1')
  write('b.js', 'const otherName = 1')
  write('password.js', 'const oldName = 2')
  symlinkSync('a.js', file('alias.js'))
  const ix = open()
  assert.equal(ix.search('oldName').length, 1)
  const prior = statSync(file('a.js'))
  write('a.js', 'const newName = 1')
  utimesSync(file('a.js'), prior.atime, prior.mtime)
  assert.deepEqual(ix.search('oldName'), [])
  assert.equal(ix.stats().indexed, 1)
  assert.equal(ix.stats().sourceReads, 1)
  write('c.md', 'newName')
  assert.equal(ix.search('newName').length, 2)
  assert.equal(ix.stats().indexed, 1)
  renameSync(file('a.js'), file('moved.js'))
  unlinkSync(file('c.md'))
  assert.equal(ix.search('newName')[0].path, 'moved.js')
  assert.equal(ix.stats().removed, 2)
  unlinkSync(file('moved.js'))
  assert.deepEqual(ix.search('newName'), [])
  assert.equal(ix.stats().indexed, 0)
  assert.equal(ix.snapshot({ force: true }).stats.indexed, 1)
})

test('predicted file preparation survives reopen through history, never through stale text', (t) => {
  const { open, write, file } = setup(t)
  write('feature.js', "import { x } from './lib.js'; export const feature=x")
  write('lib.js', 'export const x=1')
  write('spec.md', 'cachedResult')
  const options = { remember: true, project: 'cart' }
  const training = open(options)
  training.observe(['feature.js', 'spec.md'])
  training.close()
  const ix = open(options)
  const query = { paths: ['feature.js'], limit: 1 }
  assert.equal(ix.predict(query)[0].path, 'spec.md')
  const pre = ix.prefetch(query)
  assert.equal(pre.prepared, 1)
  assert.equal(ix.prefetch(query).prepared, 0)
  assert.equal(ix.search('cachedResult')[0].path, 'spec.md')
  assert.equal(ix.stats().prefetchHits, 1)
  write('spec.md', 'edited')
  assert.deepEqual(ix.search('cachedResult'), [])
  assert.equal(ix.stats().prepared, 0)
  assert.equal(open({ remember: true, project: 'other' }).predict(query)[0].path, 'lib.js')
  unlinkSync(file('spec.md'))
  assert.equal(ix.predict(query)[0].path, 'lib.js')
  assert.throws(() => ix.observe(['spec.md']), { code: 'INDEX' })
})

for (const backend of ['js', 'rust'])
  test(
    backend + ' sequential and parallel search match source with stable ordering',
    { skip: backend === 'rust' && !available() },
    async (t) => {
      const { open, write } = setup(t)
      for (let i = 0; i < 6; i++)
        write('doc' + i + '.md', 'αβ\r\nΣΩ\rHÉLLO 🌐\n' + '\n'.repeat(28) + 'Node' + i + ' INDEX\u2028NODE')
      const ix = open({ backend, workers: 3 })
      for (const query of ['node', 'INDEX', '🌐', 'héllo', 'α', 'ΣΩ', 'missing']) {
        const expected = ix.search(query)
        assert.equal(expected.length, query === 'missing' ? 0 : query === 'node' ? 12 : 6)
        const actual = await ix.searchParallel(query)
        assert.deepEqual(actual, expected)
        if (expected.length) assert.equal(ix.stats().searchWorkers, 3)
      }
      assert.equal(ix.search('index')[0].line, 32)
      assert.equal(ix.search('node', { limit: 3 })[2].path, 'doc1.md')
      assert.throws(() => ix.search(''), { code: 'INDEX' })
      assert.throws(() => ix.search('abc', { limit: 0 }), { code: 'INDEX' })
    },
  )

test(
  'rust and JS masks agree byte-for-byte, including long UTF-8 lines and colliding masks',
  { skip: !available() },
  () => {
    const jobs = Array.from({ length: 36 }, (_, i) => {
      const text = normalize(('K中文 ẞ Î Item' + i + '🇨🇭\r\n').repeat(i * i + 1))
      return { text, mask: sizeFor(text) }
    })
    const js = lexical(jobs, '', 0, 'js', 1)
    assert.deepEqual(lexical(jobs, '', 0, 'rust', 4), js)
    for (const query of ['item', '🇨🇭', '中', 'ß', 'ss', 'nope']) {
      const rows = jobs.map(({ text }, i) => ({ text, mask: candidate(js[i], Buffer.from(query)) }))
      const naive = jobs.map(({ text }) =>
        text
          .split('\n')
          .flatMap((line, i) => (line.includes(query) ? [i] : []))
          .slice(0, 100),
      )
      assert.deepEqual(lexical(rows, query, 100, 'rust', 4), naive)
      assert.deepEqual(lexical(rows, query, 100, 'js', 1), naive)
    }
  },
)

test('rejects a stale JS result when the repository changes during worker dispatch', async (t) => {
  const { open, write } = setup(t)
  write('a.md', 'needle')
  write('b.md', 'needle')
  const ix = open({ workers: 2 })
  const pending = ix.searchParallel('needle')
  write('a.md', 'replacement')
  await assert.rejects(pending, { code: 'STALE' })
  assert.equal(ix.search('needle').length, 1)
})

test('folded Unicode offsets still reveal the actual matching source', (t) => {
  const { open, write } = setup(t)
  write('large.md', 'İ'.repeat(800) + 'TargetSymbol')
  const rows = open({ backend: 'auto' }).search('targetsymbol')
  assert.equal(rows.length, 1)
  assert.ok(rows[0].text.includes('TargetSymbol'))
})

test('filters and visit memory are scoped to the authorized project', (t) => {
  const { open, write } = setup(t)
  write('a.md', 'one')
  write('b.md', 'two')
  const same = open({ project: 'p', remember: true })
  same.observe(['a.md', 'b.md'])
  const fresh = open({ project: 'q', remember: true })
  assert.equal(fresh.snapshot().stats.indexed, 2)
  assert.deepEqual(fresh.predict({ paths: ['a.md'] }), [])
  const reopened = open({ project: 'p', remember: true })
  assert.equal(reopened.snapshot().stats.indexed, 0)
  assert.equal(reopened.predict({ paths: ['a.md'] })[0].path, 'b.md')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  linkSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createFastIndex } from '../src/index75/index.js'
import { buildCodeGraph } from '../src/graph73/index.js'

function setup(t) {
  const temp = mkdtempSync(join(tmpdir(), 'index75-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, 'app'),
    directory = join(temp, 'cache'),
    graphDir = join(directory, '.index75')
  mkdirSync(root)
  const file = (path) => join(root, path)
  const write = (path, text) => writeFileSync(file(path), text)
  const open = (options = {}, policy = {}) => {
    const index = createFastIndex({ repository: { root, directory, ...policy }, ...options })
    t.after(() => index.close())
    return index
  }
  return { root, temp, directory, open, file, write, graphDir }
}
const names = (s) => s.files.map((f) => f.path)
const persisted = { project: 'private-inventory', persistGraph: true }

test('repeated reads revalidate metadata without Python or source IO, and isolate snapshots', (t) => {
  const { write, open, directory } = setup(t)
  write('math.js', 'export const answer = 42')
  const index = open()
  const cold = index.snapshot()
  assert.equal(cold.stats.sourceReads, 1)
  assert.equal(cold.stats.graphRoute, 'built')
  cold.graph.symbols.length = 0
  cold.files[0].text = 'bad'
  const warm = index.snapshot()
  assert.equal(warm.stats.scanRoute, 'metadata')
  assert.equal(warm.stats.sourceReads, 0)
  assert.equal(warm.stats.scans, 1)
  assert.equal(warm.stats.fastHits, 1)
  assert.match(warm.files[0].text, /answer/)
  assert.deepEqual(warm.graph, buildCodeGraph(warm.files))
  assert.deepEqual(readdirSync(directory), ['.repo72'])
  const forced = index.snapshot({ force: true })
  assert.equal(forced.stats.graphBuilds, 2)
  assert.equal(forced.stats.sourceReads, 1)
  index.close()
  assert.throws(() => index.snapshot(), { code: 'CLOSED' })
})

test('same-length changes, directory moves, empty directories, additions and removals invalidate', (t) => {
  const { file, write, open } = setup(t)
  mkdirSync(file('lib'))
  mkdirSync(file('empty'))
  write('lib/tax.ts', 'export const TAX = 10')
  write('untouched.ts', 'export const fee = 7')
  const index = open(persisted)
  const first = index.snapshot()
  const before = statSync(file('lib/tax.ts'))
  write('lib/tax.ts', 'export const VAT = 11')
  utimesSync(file('lib/tax.ts'), before.atime, before.mtime)
  const changed = index.snapshot()
  assert.notEqual(changed.revision, first.revision)
  assert.equal(changed.stats.sourceReads, 1)
  assert.ok(changed.graph.symbols.some((s) => s.name === 'VAT'))
  renameSync(file('lib'), file('move'))
  write('empty/new.js', 'export const flag=1')
  assert.deepEqual(names(index.snapshot()), ['empty/new.js', 'move/tax.ts', 'untouched.ts'])
  unlinkSync(file('move/tax.ts'))
  const last = index.snapshot()
  assert.deepEqual(names(last), ['empty/new.js', 'untouched.ts'])
  assert.deepEqual(last.graph, buildCodeGraph(last.files))
  assert.equal(last.stats.removed, 1)
  assert.equal(index.snapshot().stats.scanRoute, 'metadata')
})

test('project-specific disk hits preserve graph parity without plaintext source, names or project labels', (t) => {
  const { write, open, directory, graphDir } = setup(t)
  write('warehouse.js', 'export function privateWidget(){return "special-private-message"}')
  write('price.js', "import { privateWidget } from './warehouse.js'; export const stock = privateWidget()")
  const first = open(persisted).snapshot()
  assert.equal(first.stats.graphWrites, 1)
  const restored = open(persisted).snapshot()
  assert.equal(restored.stats.sourceReads, 2)
  assert.equal(restored.stats.graphRoute, 'disk')
  assert.equal(restored.stats.graphBuilds, 0)
  assert.deepEqual(restored.graph, first.graph)
  assert.equal(open().snapshot().stats.graphRoute, 'built')
  assert.equal(open({ ...persisted, project: 'another' }).snapshot().stats.graphRoute, 'built')
  assert.deepEqual(names(open(persisted, { exclude: ['warehouse.js'] }).snapshot()), ['price.js'])
  for (const dir of [graphDir, join(directory, '.repo72')])
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      assert.equal(statSync(path).mode & 0o777, 0o600)
      const data = readFileSync(path)
      for (const text of ['warehouse.js', 'privateWidget', 'special-private-message', persisted.project])
        assert.ok(!data.includes(text))
    }
})

test('tampering forces rebuild and unsafe graph symlinks are rejected', (t) => {
  const { open, write, graphDir, file } = setup(t)
  write('a.js', 'const old = 1')
  const initial = open(persisted).snapshot()
  const target = join(graphDir, readdirSync(graphDir)[0])
  const data = readFileSync(target)
  data[28] ^= 1
  writeFileSync(target, data)
  const recovered = open(persisted).snapshot()
  assert.equal(recovered.stats.graphRoute, 'built')
  assert.deepEqual(recovered.graph, initial.graph)
  unlinkSync(target)
  symlinkSync(file('a.js'), target)
  assert.throws(() => open(persisted).snapshot(), { code: 'CACHE' })
  assert.equal(readFileSync(file('a.js'), 'utf8'), 'const old = 1')
})

test('a stale encrypted graph cannot cross a source replacement or an excluded boundary', (t) => {
  const { open, write, file } = setup(t)
  write('private-key.js', 'const hidden=0')
  write('a.js', 'const old = 0')
  const old = open(persisted).snapshot()
  write('b.js', 'const newName=1')
  renameSync(file('b.js'), file('a.js'))
  const fresh = open(persisted).snapshot()
  assert.notEqual(old.revision, fresh.revision)
  assert.equal(fresh.stats.graphCacheHits, 0)
  assert.deepEqual(names(fresh), ['a.js'])
  assert.deepEqual(fresh.graph, buildCodeGraph(fresh.files))
})

test('reconsiders hard links and invalid inputs when their eligibility changes', (t) => {
  const { open, write, file, temp } = setup(t)
  write('binary.js', Buffer.from([0]))
  write('linked.js', 'const a=0')
  const outside = join(temp, 'outside')
  linkSync(file('linked.js'), outside)
  const ix = open()
  assert.deepEqual(names(ix.snapshot()), [])
  unlinkSync(outside)
  assert.deepEqual(names(ix.snapshot()), ['linked.js'])
  write('binary.js', 'const b=1')
  assert.deepEqual(names(ix.snapshot()), ['binary.js', 'linked.js'])
  linkSync(file('binary.js'), outside)
  assert.deepEqual(names(ix.snapshot()), ['linked.js'])
})

test('a failed traversal cannot serve the last good graph', (t) => {
  const { root, open, write } = setup(t)
  write('a.js', 'export const key=2')
  const index = open()
  index.snapshot()
  renameSync(root, root + '-old')
  symlinkSync(root + '-old', root)
  assert.throws(() => index.snapshot(), { code: 'REPO' })
  assert.throws(() => index.snapshot(), { code: 'REPO' })
})

test('Python cache respects immutable inputs and new unresolved references', (t) => {
  const { open, write } = setup(t)
  write('model.py', 'def total(x):\n    return x * 2\n')
  write('app.py', 'from model import total\ndef usage(x):\n    return total(x)\n')
  const built = open(persisted).snapshot()
  assert.equal(built.stats.graphWrites, 1)
  const ix = open(persisted)
  const reused = ix.snapshot()
  assert.deepEqual(reused.graph, built.graph)
  assert.equal(reused.stats.graphRoute, 'disk')
  write('model.py', 'def renamed(x):\n    return x * 2\n')
  const refreshed = ix.snapshot()
  assert.equal(refreshed.stats.graphRoute, 'built')
  assert.deepEqual(refreshed.graph, buildCodeGraph(refreshed.files))
})

test('incomplete parses remain out of the persistent graph cache', (t) => {
  const { open, write, graphDir } = setup(t)
  write('broken.ts', 'export function broken( {')
  const s = open(persisted).snapshot()
  assert.ok(s.graph.diagnostics.length > 0)
  assert.equal(s.stats.graphWrites, 0)
  assert.deepEqual(readdirSync(graphDir), [])
})

test('warm reads work without a scanner and changed inputs fail closed if scanning is unavailable', (t) => {
  const { write, open } = setup(t)
  write('store.md', 'before')
  const index = open()
  index.snapshot()
  const original = process.env.PATH
  try {
    process.env.PATH = ''
    assert.equal(index.snapshot().stats.scanRoute, 'metadata')
    write('store.md', 'after')
    assert.throws(() => index.snapshot(), { code: 'REPO' })
  } finally {
    process.env.PATH = original
  }
  assert.equal(index.snapshot().files[0].text, 'after')
})

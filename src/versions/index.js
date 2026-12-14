import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  renameSync,
  rmSync,
  openSync,
  closeSync,
  linkSync,
  readdirSync,
} from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { encode, decode } from '../binary.js'
import { check, Fault } from '../core.js'
import { sha256 } from '../store/sync.js'
import { lowerProgram } from '../program/core.js'

const validKey = (s) => typeof s === 'string' && /^[a-zA-Z][a-zA-Z0-9._-]{0,80}$/.test(s)
const hash = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const plain = (x) => x?.version === 3
function validate(graph) {
  if (plain(graph)) lowerProgram(graph)
  else decode(encode(graph))
}
function split(graph) {
  return new Map(
    plain(graph)
      ? [['entry', graph.entry], ...Object.entries(graph.functions).map(([k, f]) => ['fn/' + k, f])]
      : [
          ['name', graph.name],
          ['out', graph.out],
          ...graph.nodes.map((n) => ['node/' + n.id, n]),
          ...graph.ops.map((o) => ['op/' + o.id, o]),
        ],
  )
}
function diff(left, right) {
  const a = split(left),
    b = split(right)
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((k) => !same(a.get(k), b.get(k)))
    .map((key) => ({
      key,
      change: !a.has(key) ? 'add' : !b.has(key) ? 'delete' : 'change',
      before: a.get(key),
      after: b.get(key),
    }))
}
function mergeGraphs(base, ours, theirs) {
  check(plain(base) === plain(ours) && plain(ours) === plain(theirs), 'GRAPH', 'Different graph kinds')
  const edits = diff(base, theirs),
    local = split(ours),
    conflicts = []
  for (const e of edits) {
    const cur = local.get(e.key)
    if (same(cur, e.after)) continue
    if (!same(cur, e.before)) {
      conflicts.push(e.key)
      continue
    }
    if (e.change === 'delete') local.delete(e.key)
    else local.set(e.key, e.after)
  }
  check(!conflicts.length, 'CONFLICT', 'Incompatible graph edits', { conflicts })
  const collection = (prefix) =>
    [...local].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v])
  const graph = plain(base)
    ? { version: 3, entry: local.get('entry'), functions: Object.fromEntries(collection('fn/')) }
    : {
        name: local.get('name'),
        out: local.get('out'),
        nodes: collection('node/').map(([, v]) => v),
        ops: collection('op/').map(([, v]) => v),
      }
  validate(graph)
  return graph
}
export function graphRepository(root) {
  check(typeof root === 'string' && root.length, 'STORE', 'Expected a private graph directory')
  const objects = join(root, 'objects'),
    refs = join(root, 'branches')
  for (const d of [objects, refs]) mkdirSync(d, { recursive: true, mode: 0o700 })
  const file = (k) => {
    check(validKey(k), 'BRANCH', 'Invalid branch')
    return join(refs, k + '.ref')
  }
  function head(branch = 'main') {
    let id
    try {
      id = readFileSync(file(branch), 'utf8')
    } catch (e) {
      if (e.code === 'ENOENT') return null
      if (e instanceof Fault) throw e
      throw new Fault('STORE', 'Cannot read branch reference')
    }
    check(hash(id), 'INTEGRITY', 'Malformed reference')
    return id
  }
  function read(id) {
    check(hash(id), 'VERSION', 'Expected a content ID')
    try {
      const s = readFileSync(join(objects, id), 'utf8')
      check(sha256(s) === id, 'INTEGRITY', 'Damaged object')
      return JSON.parse(s)
    } catch (e) {
      if (e instanceof Fault) throw e
      throw new Fault('VERSION', 'Cannot read version object')
    }
  }
  function store(data) {
    const s = JSON.stringify(data, (_, v) => (Object.is(v, -0) ? JSON.rawJSON('-0') : v)),
      id = sha256(s)
    const tmp = join(objects, randomUUID())
    writeFileSync(tmp, s, { flag: 'wx', mode: 0o600 })
    try {
      linkSync(tmp, join(objects, id))
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      read(id)
    } finally {
      rmSync(tmp, { force: true })
    }
    return id
  }
  function metadata(id) {
    const rec = read(id)
    check(
      rec?.kind === 'commit' && hash(rec.blob) && Array.isArray(rec.parents) && rec.parents.every(hash),
      'VERSION',
      'Expected a commit',
    )
    return rec
  }
  function checkout(id = head()) {
    const { blob } = metadata(id)
    const data = read(blob)
    check(data?.kind === 'program' || data?.kind === 'scalar', 'VERSION', 'Expected a graph')
    const graph = data.kind === 'program' ? data.program : decode(Buffer.from(data.bytes, 'base64'))
    validate(graph)
    return graph
  }
  function advance(branch, expected, id) {
    const dest = file(branch),
      lock = dest + '.lock',
      tmp = dest + '.' + randomUUID()
    let fd
    try {
      fd = openSync(lock, 'wx', 0o600)
      check(head(branch) === expected, 'STALE', 'Branch moved')
      writeFileSync(tmp, id, { flag: 'wx', mode: 0o600 })
      renameSync(tmp, dest)
    } catch (e) {
      if (e.code === 'EEXIST') check(false, 'BUSY', 'Another writer holds the reference')
      throw e
    } finally {
      if (fd !== undefined) {
        closeSync(fd)
        rmSync(tmp, { force: true })
        rmSync(lock, { force: true })
      }
    }
    return id
  }
  function publish(graph, { branch = 'main', base = null, message = '', parents = base ? [base] : [] }) {
    check(typeof message === 'string' && message.length <= 1024, 'MESSAGE', 'Expected short message')
    validate(graph)
    for (const id of parents) {
      metadata(id)
      check(plain(checkout(id)) === plain(graph), 'GRAPH', 'A branch cannot switch graph format')
    }
    const blob = store(
      plain(graph)
        ? { kind: 'program', program: graph }
        : { kind: 'scalar', bytes: Buffer.from(encode(graph)).toString('base64') },
    )
    const id = store({ kind: 'commit', blob, parents, message })
    return advance(branch, base, id)
  }
  function lineage(id) {
    const found = new Map(),
      queue = [id]
    for (let i = 0; i < queue.length; i++) {
      const c = queue[i]
      if (found.has(c)) continue
      const m = metadata(c)
      found.set(c, m)
      queue.push(...m.parents)
    }
    return found
  }
  function merge(branch, other, { base, message = 'Merge' } = {}) {
    check(hash(base) && head(branch) === base, 'STALE', 'Pin the destination branch head')
    const tip = head(other),
      a = lineage(base),
      b = lineage(tip)
    if (a.has(tip)) return base
    const shared = [...a.keys()].filter((k) => b.has(k))
    const earlier = new Set(shared.flatMap((id) => a.get(id).parents))
    const bases = shared.filter((id) => !earlier.has(id))
    check(bases.length === 1, 'CONFLICT', 'Expected one merge base')
    const graph = mergeGraphs(checkout(bases[0]), checkout(base), checkout(tip))
    return publish(graph, { branch, base, message, parents: [base, tip] })
  }
  return {
    head,
    checkout,
    merge,
    commit: (graph, { branch = 'main', base = null, message } = {}) =>
      publish(graph, { branch, base, message }),
    branch: (name, from = head()) => {
      metadata(from)
      return advance(name, null, from)
    },
    branches: () =>
      Object.fromEntries(
        readdirSync(refs)
          .filter((f) => f.endsWith('.ref'))
          .map((f) => [f.slice(0, -4), head(f.slice(0, -4))]),
      ),
    log: (id = head()) => (id ? [...lineage(id)].map(([key, v]) => ({ id: key, ...v })) : []),
    diff: (from, to) => diff(checkout(from), checkout(to)),
    restore: (from, { base, branch = 'main' } = {}) => {
      check(hash(base) && lineage(base).has(from), 'VERSION', 'Restore from an ancestor')
      return publish(checkout(from), { base, branch, message: 'Restore ' + from })
    },
  }
}

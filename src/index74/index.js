import { realpathSync } from 'node:fs'
import { check } from '../core.js'
import { createRepoMemory } from '../repo72/index.js'
import { hash, openCache } from '../repo72/cache.js'
import { buildCodeGraph } from '../graph73/index.js'
import { createContextMemory } from '../memory73/index.js'
import { available, candidate, lexical, normalize, sizeFor, threaded } from './lexical.js'

const valid = (ok) => check(ok, 'INDEX', 'Invalid repository index request')
const range = (n, max) => Number.isInteger(n) && n >= 1 && n <= max
const split = (text) => text.split(/\r\n?|\n|\u2028|\u2029/)
const tick = () => performance.now()

function excerpt(line, query) {
  const lower = line?.toLowerCase()
  let offset = lower?.indexOf(query)
  check(offset >= 0, 'PARITY', 'Index position failed source confirmation')
  // JavaScript lowercasing can expand one code point into several.
  if (lower.length !== line.length) {
    let source = 0,
      folded = 0
    for (const c of line) {
      folded += c.toLowerCase().length
      if (folded > offset) break
      source += c.length
    }
    offset = source
  }
  const start = Math.max(0, offset - 100)
  return line.slice(start, start + 480).toWellFormed()
}

export function createIndex({
  repository,
  project = 'default',
  backend = 'auto',
  workers = 4,
  remember = false,
} = {}) {
  valid(
    ['js', 'rust', 'auto'].includes(backend) &&
      range(workers, 16) &&
      typeof remember === 'boolean' &&
      typeof project === 'string' &&
      project.trim() &&
      project.isWellFormed() &&
      project.length <= 4096,
  )
  let repo = createRepoMemory(repository)
  const owner = hash(JSON.stringify([realpathSync(repository.root), project]))
  const seed = hash(
    JSON.stringify([
      'index74-v1',
      owner,
      repository.extensions,
      repository.exclude,
      process.versions.unicode,
    ]),
  )
  const cache = openCache(repository.directory, seed)
  let entries = cache.load(),
    state,
    closed = false
  let engine = backend === 'auto' ? (available() ? 'rust' : 'js') : backend
  check(engine !== 'rust' || available(), 'NATIVE', 'Build rust74 first or choose auto')
  const history = createContextMemory({
    project: owner,
    directory: remember ? repository.directory : undefined,
  })
  const hot = new Map()
  const counts = { graphBuilds: 0, refreshes: 0, searches: 0, fallbacks: 0, prefetchHits: 0, totalIndexed: 0 }
  const open = () => check(!closed, 'CLOSED', 'Index closed')
  function run(rows, query, limit, n) {
    try {
      return lexical(rows, query, limit, engine, n)
    } catch (e) {
      if (backend !== 'auto' || e.code !== 'NATIVE') throw e
      counts.fallbacks++
      engine = 'js'
      return lexical(rows, query, limit, engine, n)
    }
  }

  function refresh({ force = false } = {}) {
    open()
    const { files, stats } = repo.snapshot({ force })
    const revision = hash(JSON.stringify(files.map((f) => [f.path, f.digest])))
    const start = tick()
    counts.refreshes++
    if (revision === state?.revision && !force) {
      Object.assign(counts, stats, { indexed: 0, reused: files.length, indexMs: tick() - start, graphMs: 0 })
      return state
    }
    const next = new Map(),
      changed = [],
      jobs = [],
      byPath = new Map()
    for (const file of files) {
      const key = hash(file.path),
        old = entries.get(key)
      const row = { ...file, key }
      byPath.set(file.path, row)
      if (!force && old?.bits && old.stamp === file.digest) next.set(key, old)
      else {
        const text = normalize(file.text)
        jobs.push({ text, mask: sizeFor(text) })
        changed.push(row)
      }
    }
    const bits = run(jobs, '', 0, workers)
    changed.forEach(({ key, digest }, i) => next.set(key, { stamp: digest, bits: bits[i] }))
    if (changed.length || next.size !== entries.size) cache.save(next)
    for (const [path, f] of hot) if (byPath.get(path)?.digest !== f.digest) hot.delete(path)
    entries = next
    state = { revision, byPath, files }
    counts.totalIndexed += jobs.length
    Object.assign(counts, stats, {
      indexed: jobs.length,
      reused: files.length - jobs.length,
      indexMs: tick() - start,
      graphMs: 0,
    })
    return state
  }
  function graph(s) {
    if (!s.graph) {
      const start = tick()
      s.graph = buildCodeGraph(s.files)
      counts.graphBuilds++
      counts.graphMs = tick() - start
    }
    return s.graph
  }
  function stats() {
    return { ...counts, backend: engine, workers, prepared: hot.size, revision: state?.revision }
  }
  function snapshot(options) {
    const s = refresh(options)
    return {
      files: s.files.map((f) => ({ ...f })),
      graph: structuredClone(graph(s)),
      revision: s.revision,
      stats: stats(),
    }
  }

  function prepare(input, { limit = 20 } = {}) {
    valid(
      typeof input === 'string' &&
        input.isWellFormed() &&
        input.length <= 256 &&
        input.trim() &&
        !/[\x00-\x1f\u2028\u2029]/.test(input) &&
        range(limit, 256),
    )
    const query = input.trim().toLowerCase(),
      q = Buffer.from(query)
    const s = refresh(),
      rows = [],
      selected = []
    for (const file of s.byPath.values()) {
      const mask = candidate(entries.get(file.key).bits, q)
      if (!mask) continue
      const hit = hot.get(file.path)
      if (hit) counts.prefetchHits++
      rows.push({ mask, text: hit?.text ?? normalize(file.text), lines: hit?.lines })
      selected.push({ file, hit })
    }
    return { revision: s.revision, query, limit, rows, selected }
  }

  function render(job, hits, n) {
    const { limit, selected, query } = job,
      out = []
    counts.searches++
    counts.candidates = selected.length
    counts.searchWorkers = Math.min(n, selected.length)
    for (const [i, indexes] of hits.entries()) {
      if (!indexes.length) continue
      const { file, hit } = selected[i],
        lines = hit?.source ?? split(file.text)
      for (const row of indexes) {
        out.push({ path: file.path, line: row + 1, text: excerpt(lines[row], query) })
        if (out.length >= limit) return out
      }
    }
    return out
  }
  function search(query, options) {
    const job = prepare(query, options)
    return render(job, run(job.rows, job.query, job.limit, 1), 1)
  }
  async function searchParallel(query, options) {
    const job = prepare(query, options)
    if (engine === 'rust') {
      const hits = run(job.rows, job.query, job.limit, workers)
      return render(job, hits, engine === 'rust' ? workers : 1)
    }
    const hits = await threaded(job.rows, job.query, job.limit, workers)
    if (workers > 1 && job.rows.length > 1)
      check(refresh().revision === job.revision, 'STALE', 'Repository changed during retrieval')
    return render(job, hits, workers)
  }
  function predictions(s, { paths = [], limit = 5 } = {}) {
    return history.predict({ paths, graph: graph(s), limit })
  }
  function prefetch(options) {
    const s = refresh(),
      predictionsList = predictions(s, options)
    let bytes = 0,
      prepared = 0
    const next = new Map()
    for (const { path } of predictionsList) {
      const file = s.byPath.get(path),
        size = Buffer.byteLength(file.text)
      if (bytes + size > 4 * 1024 * 1024 || next.size >= 32) continue
      bytes += size
      let warm = hot.get(path)
      if (!warm) {
        const text = normalize(file.text)
        warm = { text, lines: text.split('\n'), source: split(file.text), digest: file.digest }
        prepared++
      }
      next.set(path, warm)
    }
    hot.clear()
    for (const [path, item] of next) hot.set(path, item)
    return { predictions: predictionsList, prepared, retained: hot.size, bytes, revision: s.revision }
  }
  return {
    snapshot,
    stats,
    search,
    searchParallel,
    prefetch,
    observe(paths) {
      const s = refresh()
      valid(Array.isArray(paths) && paths.every((path) => s.byPath.has(path)))
      return history.observe(paths)
    },
    predict: (options) => predictions(refresh(), options),
    close() {
      if (closed) return
      closed = true
      history.close()
      repo = undefined
      hot.clear()
      entries.clear()
      state = undefined
    },
  }
}

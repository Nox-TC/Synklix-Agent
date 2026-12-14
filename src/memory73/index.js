import { createRequire } from 'node:module'
import { createHmac, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { check } from '../core.js'
export { packDelta, applyDelta } from './delta.js'

const require = createRequire(import.meta.url)
const valid = (ok) => check(ok, 'MEMORY', 'Invalid project, graph or file visits')
const pathOK = (p) =>
  typeof p === 'string' &&
  p.isWellFormed() &&
  p.length > 0 &&
  p.length <= 1024 &&
  !/[\\\x00-\x1f]|^[a-zA-Z]:/.test(p) &&
  p.split('/').every((part) => part && part !== '.' && part !== '..')
function pathsOf(paths) {
  valid(Array.isArray(paths) && paths.length <= 256 && [...paths].every(pathOK))
  return [...new Set(paths)]
}

// The host controls the parent location. Never derive filenames from a
// project, visit or graph. The key protects identifiers from casual disclosure
// and is kept in the same private database, not an external secret service.
function privateFile(directory) {
  if (directory === undefined) return ':memory:'
  valid(typeof directory === 'string' && directory.trim())
  const base = resolve(directory)
  mkdirSync(base, { recursive: true, mode: 0o700 })
  check(lstatSync(base).isDirectory(), 'CACHE', 'Expected a private cache location')
  const dir = join(base, '.memory73')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const secure = (info) =>
    typeof process.getuid !== 'function' || (!(info.mode & 0o077) && info.uid === process.getuid())
  const info = lstatSync(dir)
  check(info.isDirectory() && secure(info), 'CACHE', 'Unsafe memory directory')
  const file = join(dir, 'context.sqlite')
  const fd = openSync(
    file,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  )
  try {
    const stat = fstatSync(fd)
    check(
      stat.isFile() && stat.nlink === 1 && secure(stat) && lstatSync(file).isFile(),
      'CACHE',
      'Unsafe memory file',
    )
  } finally {
    closeSync(fd)
  }
  return file
}

function currentGraph(graph) {
  valid(
    Array.isArray(graph?.symbols) &&
      graph.symbols.length <= 250000 &&
      Array.isArray(graph.edges) &&
      graph.edges.length <= 500000,
  )
  const symbols = new Map(),
    files = new Set()
  for (const item of graph.symbols) {
    valid(typeof item?.id === 'string' && item.id && pathOK(item.path))
    valid(!symbols.has(item.id) || symbols.get(item.id) === item.path)
    symbols.set(item.id, item.path)
    files.add(item.path)
  }
  valid(files.size <= 32768)
  return { symbols, files }
}

export function createContextMemory({ directory, project = 'default' } = {}) {
  valid(typeof project === 'string' && project.isWellFormed() && project.trim() && project.length <= 4096)
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(privateFile(directory))
  let closed = false
  const open = () => check(!closed, 'CLOSED', 'Context memory closed')
  let key
  try {
    db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS salt (id INTEGER PRIMARY KEY CHECK(id=1), seed BLOB) STRICT;
      CREATE TABLE IF NOT EXISTS visits (seq INTEGER PRIMARY KEY, project TEXT, files TEXT) STRICT;
      CREATE INDEX IF NOT EXISTS recent ON visits(project,seq);
    `)
    db.prepare('INSERT OR IGNORE INTO salt VALUES(1,?)').run(randomBytes(32))
    key = db.prepare('SELECT seed FROM salt WHERE id=1').get().seed
    valid(key.length === 32)
  } catch (e) {
    db.close()
    throw e
  }
  const owner = createHmac('sha256', key).update(project).digest('hex')
  const hash = (path) => createHmac('sha256', key).update(owner).update(path).digest('hex')
  const events = db.prepare('SELECT files FROM visits WHERE project=? ORDER BY seq DESC LIMIT 128')

  function observe(paths) {
    open()
    const files = pathsOf(paths)
    valid(files.length > 0)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO visits(project,files) VALUES(?,?)').run(owner, JSON.stringify(files.map(hash)))
      db.prepare(
        `DELETE FROM visits WHERE project=? AND seq NOT IN
        (SELECT seq FROM visits WHERE project=? ORDER BY seq DESC LIMIT 128)`,
      ).run(owner, owner)
      const jobs = db.prepare('SELECT COUNT(*) AS n FROM visits WHERE project=?').get(owner).n
      db.exec('COMMIT')
      return { status: 'observed', files: files.length, jobs }
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }

  function predict({ paths = [], graph, limit = 5 } = {}) {
    open()
    valid(Number.isInteger(limit) && limit >= 1 && limit <= 256)
    const { symbols, files } = currentGraph(graph)
    const seeds = new Set(pathsOf(paths))
    const current = new Set([...seeds].filter((p) => files.has(p)))
    if (seeds.size && !current.size) return []
    const byKey = new Map([...files].map((path) => [hash(path), path]))
    const ranked = new Map()
    function item(path) {
      if (!ranked.has(path))
        ranked.set(path, { path, score: 0, visits: 0, together: 0, next: 0, neighbor: false })
      return ranked.get(path)
    }
    const jobs = events.all(owner).map(({ files: encoded }) => {
      const ids = JSON.parse(encoded)
      valid(
        Array.isArray(ids) &&
          ids.length <= 256 &&
          ids.every((id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)),
      )
      return ids.map((id) => byKey.get(id)).filter(Boolean)
    })
    for (let i = 0; i < jobs.length; i++) {
      const row = jobs[i],
        weight = 2 ** (-i / 32)
      const hit = row.some((p) => current.has(p))
      for (const path of row)
        if (!current.has(path)) {
          const s = item(path)
          s.visits++
          if (!current.size) s.score += weight
          else if (hit) {
            s.together++
            s.score += weight
          }
        }
      // Rows are newest first. Only completed transitions provide evidence.
      if (hit && i > 0)
        for (const path of jobs[i - 1])
          if (!current.has(path)) {
            const s = item(path)
            s.next++
            s.score += weight * 0.8
          }
    }
    for (const edge of graph.edges) {
      if (!['import', 'call', 'reference', 'extends'].includes(edge?.kind)) continue
      const from = symbols.get(edge.from),
        to = symbols.get(edge.to)
      if (!from || !to || current.has(from) === current.has(to)) continue
      const s = item(current.has(from) ? to : from)
      if (!s.neighbor) s.score += 0.7
      s.neighbor = true
    }
    return [...ranked.values()]
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .slice(0, limit)
      .map((s) => ({ ...s, score: Number(s.score.toFixed(6)) }))
  }
  return {
    observe,
    predict,
    close() {
      if (!closed) {
        closed = true
        key.fill(0)
        db.close()
      }
    },
  }
}

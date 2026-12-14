import { spawnSync } from 'node:child_process'
import { closeSync, constants, openSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, Fault } from '../core.js'
import { filter, hash, openCache, possible } from './cache.js'

const walker = fileURLToPath(new URL('./scan.py', import.meta.url))
const helper = fileURLToPath(new URL('../project/snapshot.py', import.meta.url))
const defaults = '.js .ts .jsx .tsx .mjs .cjs .mts .cts .py .pyi .go .rs .c .cpp .h .hpp .java .cs .kt .swift .php .md .json .sql .css .html .rb .toml .sh'.split(' ')
const valid = (value) => check(value, 'REPO', 'Invalid repository request')
const record = (v) => v && typeof v === 'object' && !Array.isArray(v)
const integer = (n, max) => Number.isSafeInteger(n) && n >= 1 && n <= max
const relative = (p) => typeof p === 'string' && integer(Buffer.byteLength(p), 1024) &&
  p.isWellFormed() && !/[\\\x00-\x1f]|^\w:/.test(p) && p.split('/').every((s) => s && !s.startsWith('.'))
const clip = (s, n) => s.length <= n ? s : s.slice(0, n).toWellFormed()
const queryText = (q) => {
  valid(typeof q === 'string' && q.length <= 256 && q.trim() && q.isWellFormed() && !/[\x00-\x1f]/.test(q))
  return q.trim().toLowerCase()
}

function guarded(fn) {
  try {
    return fn()
  } catch (e) {
    if (e instanceof Fault) throw e
    throw new Fault('REPO', 'Repository or private index unavailable')
  }
}

function scan(root, options) {
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const child = spawnSync('python3', ['-I', '-S', '-B', walker, helper], {
      stdio: ['pipe', 'pipe', 'pipe', fd], input: JSON.stringify(options),
      timeout: 30000, maxBuffer: 32 * 1024 * 1024,
    })
    check(child.status !== 2, 'LIMIT', 'Repository traversal or content limit exceeded')
    check(child.status === 0, 'REPO', 'Cannot scan repository safely with Python 3')
    return child.stdout
  } finally {
    closeSync(fd)
  }
}

function decode(bytes) {
  if (bytes.includes(0)) return null
  let text
  try {
    text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
  const lines = text.split(/\r\n?|\n/, 65537)
  if (lines.length > 65536) return null
  return { text, lines, digest: hash(bytes) }
}

// A lexical declaration hint, never a claim of scope or type resolution.
function symbol(line) {
  const head = line.slice(0, 512).trimStart()
  return /^(?:(?:export|default|async|public|private|static|abstract|pub)\s+)*(?:class|function\*?|const|let|var|interface|enum|type|def|func|fn|struct|trait|mod)\s+([\w$]+)/.exec(head)?.[1] ??
    /^#{1,6}\s+(.{1,120})/.exec(head)?.[1] ?? /^"([^"]{1,120})"\s*:/.exec(head)?.[1]
}

export function createRepoMemory(options) {
  valid(record(options))
  const { root, directory, extensions = defaults, exclude = [] } = options
  valid([root, directory].every((p) => typeof p === 'string' && p.trim()) &&
    Array.isArray(extensions) && integer(extensions.length, 128) &&
    [...extensions].every((s) => typeof s === 'string' && /^\.[a-z0-9]{1,12}$/.test(s)) &&
    Array.isArray(exclude) && exclude.length <= 512 && [...exclude].every(relative))
  check(constants.O_NOFOLLOW && constants.O_DIRECTORY, 'REPO', 'POSIX descriptor support required')
  const base = resolve(root)
  const policy = { extensions: [...new Set(extensions)].sort(), exclude: [...new Set(exclude)].sort() }
  const cache = guarded(() => openCache(directory, hash(JSON.stringify([1, realpathSync(base), policy]))))
  let index = guarded(() => cache.load()), current = new Map(), latest = null

  function refreshFor({ force = false, query, path, all = false } = {}) {
    return guarded(() => {
      const known = Object.create(null)
      const want = path && hash(path)
      for (const [key, file] of index) {
        const needed = !file.content && file.bits && (all || want === key || (query && possible(file.bits, query)))
        if (!force && !needed) known[key] = file.stamp
      }
      const bytes = scan(base, { ...policy, known })
      const next = new Map(), files = new Map()
      const stats = { files: 0, sourceReads: 0, sourceBytes: 0, reused: 0, added: 0, changed: 0, removed: index.size }
      let pos = 0, invalid = 0, lineCount = 0
      while (pos < bytes.length) {
        const end = bytes.indexOf(10, pos)
        valid(end >= pos)
        const [name, stamp, size] = JSON.parse(bytes.toString('utf8', pos, end))
        pos = end + 1
        if (name === null) {
          stats.entries = stamp
          stats.skipped = size + invalid
          break
        }
        const key = hash(name)
        let file = index.get(key)
        if (!file) stats.added++
        else {
          stats.removed--
          if (file.stamp !== stamp) stats.changed++
        }
        if (size === null) stats.reused++
        else {
          const data = bytes.subarray(pos, pos + size)
          pos += size
          stats.sourceReads++
          stats.sourceBytes += size
          const content = decode(data)
          file = { stamp, content, bits: content && filter(content.lines.join('\n')) }
        }
        next.set(key, file)
        if (!file.bits) invalid++
        else {
          lineCount += file.content?.lines.length ?? 0
          check(lineCount <= 1000000, 'LIMIT', 'Too many source lines in memory')
          files.set(name, file)
        }
      }
      valid(pos === bytes.length && stats.entries !== undefined)
      if (stats.changed || stats.removed || stats.added || force) cache.save(next)
      current = files
      index = next
      latest = { ...stats, files: files.size }
      return { ...latest }
    })
  }

  function find(query, options, definitions) {
    const q = queryText(query)
    valid(record(options))
    const { limit = 20 } = options
    valid(integer(limit, 100))
    refreshFor({ query: q })
    const buckets = [[], [], []]
    for (const [path, { content, bits }] of current) {
      if (!content || !possible(bits, q)) continue
      for (let i = 0; i < content.lines.length; i++) {
        const line = content.lines[i]
        const pos = line.toLowerCase().indexOf(q)
        if (pos < 0) continue
        const name = symbol(line)
        const label = name?.toLowerCase()
        const rank = label === q ? 0 : label?.includes(q) ? 1 : 2
        if ((definitions && rank === 2) || buckets[rank].length >= limit) continue
        const start = Math.max(0, pos - 100)
        const text = clip(line.slice(start).toWellFormed(), 480)
        buckets[rank].push({ path, line: i + 1, text, ...(rank < 2 && { symbol: name }) })
      }
    }
    return buckets.flat().slice(0, limit)
  }

  return {
    refresh(options = {}) {
      valid(record(options) && (options.force === undefined || typeof options.force === 'boolean'))
      return refreshFor({ force: options.force })
    },
    // Materialize the approved snapshot once for graph compilation. Only
    // missing or modified files require content reads on the next refresh.
    snapshot({force = false} = {}) {
      valid(typeof force === 'boolean')
      const stats = refreshFor({all:true,force})
      const files = Array.from(current, ([path,{content}]) => ({path,text:content.text,digest:content.digest}))
      return {files, stats}
    },
    stats: () => latest && { ...latest },
    search: (query, options = {}) => find(query, options, false),
    symbols: (query, options = {}) => find(query, options, true),
    read(path, options = {}) {
      valid(relative(path) && record(options))
      const { start = 1, lines = 80, maxChars = 65536 } = options
      valid(integer(start, 1048577) && integer(lines, 1000) && integer(maxChars, 65536))
      refreshFor({ path })
      const content = current.get(path)?.content
      check(content && start <= content.lines.length, 'MISSING', 'Source or line unavailable')
      const text = content.lines.slice(start - 1, start - 1 + lines).join('\n')
      const value = clip(text, maxChars)
      const end = start + value.split('\n').length - 1
      return { path, start, end, text: value, digest: content.digest,
        truncated: value.length < text.length || end < content.lines.length }
    },
    context(query, options = {}) {
      valid(record(options))
      const { maxChars = 4000, radius = 2, limit = 12 } = options
      valid(integer(maxChars, 65536) && Number.isInteger(radius) && radius >= 0 && radius <= 20)
      const hits = find(query, { limit }, false)
      const shown = new Map()
      let text = '', blocks = 0
      for (const hit of hits) {
        const { path, line } = hit
        const lines = current.get(path).content.lines
        if (!shown.has(path)) shown.set(path, new Set())
        const used = shown.get(path)
        if (used.has(line)) continue
        const prefix = (text ? '\n\n' : '') + path + ':' + line + '\n'
        const left = maxChars - text.length - prefix.length
        if (left <= 0) continue
        let first = line, last = line, body = clip(hit.text, left)
        if (lines[line - 1].length <= left) body = lines[line - 1]
        for (let n = 1; n <= radius; n++) {
          const a = line - n, b = line + n
          if (a === first - 1 && a >= 1 && !used.has(a) && lines[a - 1].length + 1 + body.length <= left) {
            first = a
            body = lines[a - 1] + '\n' + body
          }
          if (b === last + 1 && b <= lines.length && !used.has(b) && lines[b - 1].length + 1 + body.length <= left) {
            last = b
            body += '\n' + lines[b - 1]
          }
        }
        for (let n = first; n <= last; n++) used.add(n)
        text += prefix + body
        blocks++
      }
      return { text, blocks, matches: hits.length }
    },
  }
}

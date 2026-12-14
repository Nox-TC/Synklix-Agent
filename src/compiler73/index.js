import { check } from '../core.js'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { buildCodeGraph } from '../graph73/index.js'
import { createContextMemory, packDelta } from '../memory73/index.js'
import { createRepoMemory } from '../repo72/index.js'
import { selectContext, fullContext } from '../select73/index.js'
import { meter } from '../v6/codec.js'

export { buildCodeGraph } from '../graph73/index.js'
export { createContextMemory, packDelta, applyDelta } from '../memory73/index.js'
export { scoreWindow } from '../ranker73/index.js'
export { selectContext, fullContext } from '../select73/index.js'

const hash = (s) => createHash('sha256').update(s).digest('hex')
const valid = (ok, why) => check(ok, 'COMPILER', why)
const inputLimit = 2 * 1024 * 1024
const bounds = (n) => Number.isSafeInteger(n) && n >= 1
function snapshot(files) {
  valid(Array.isArray(files) && files.length > 0 && files.length <= 8192, 'Supply a nonempty source set')
  return files.map((f) => {
    valid(typeof f?.path === 'string' && typeof f.text === 'string', 'Expected relative path and source')
    return { path: f.path, text: f.text, digest: hash(f.text) }
  })
}

// The graph spans the entire authorized snapshot. Large source sets are
// shortlisted before tokenization. A partial set must never look complete.
function shortlist(files, graph, query, focusPath) {
  let bytes = 0,
    lines = 0
  const sizes = files.map((f) => {
    const n = Buffer.byteLength(f.text),
      l = f.text.split(/\r\n?|\n/).length
    bytes += n
    lines += l
    return { f, n, l }
  })
  if (bytes <= inputLimit && lines <= 150000 && files.length <= 1024) return files
  const words = new Set(query.toLowerCase().match(/[\p{L}_$][\p{L}\p{N}_$]{2,}/gu) ?? [])
  const scores = new Map(),
    index = new Map()
  for (const s of graph.symbols) {
    index.set(s.id, s.path)
    if (words.has(s.name.toLowerCase())) scores.set(s.path, 5)
  }
  for (const { path } of files) if (path === focusPath || query.includes(path)) scores.set(path, 100)
  const seeds = new Set(scores.keys())
  for (const edge of graph.edges) {
    const to = index.get(edge.to)
    if (seeds.has(edge.path) && to && !scores.has(to)) scores.set(to, 1)
  }
  bytes = 0
  lines = 0
  const chosen = []
  for (const { f, n, l } of sizes.sort((a, b) => (scores.get(b.f.path) ?? 0) - (scores.get(a.f.path) ?? 0))) {
    if (!scores.has(f.path)) break
    if (chosen.length >= 1024 || bytes + n > inputLimit || lines + l > 150000) {
      if (seeds.has(f.path)) return []
      continue
    }
    bytes += n
    lines += l
    chosen.push(f)
  }
  return chosen
}

export function createContextCompiler({
  files,
  repository,
  project = 'default',
  directory,
  encoding = 'o200k_base',
  hardMaxTokens = 32768,
  remember = false,
} = {}) {
  valid((files !== undefined) !== (repository !== undefined), 'Choose one in-memory or repository source')
  valid(bounds(hardMaxTokens) && hardMaxTokens <= 131072, 'Invalid host token limit')
  valid(
    typeof project === 'string' && project.length > 0 && typeof remember === 'boolean',
    'Invalid project policy',
  )
  const disk = repository ? createRepoMemory(repository) : null
  const memory = createContextMemory({
    directory: remember ? (directory ?? repository?.directory) : undefined,
    project: hash(JSON.stringify([project, disk ? resolve(repository.root) : null])),
  })
  const count = meter(encoding)
  const sessions = new Map()
  let data,
    graph,
    revision,
    closed = false,
    builds = 0,
    cacheBytes = 0,
    reads = 0,
    queries = 0
  function open() {
    check(!closed, 'CLOSED', 'Context compiler closed')
  }
  function update(rows) {
    const id = hash(JSON.stringify(rows.map((f) => [f.path, f.digest])))
    if (id === revision) return
    const next = buildCodeGraph(rows)
    data = rows
    graph = next
    revision = id
    builds++
  }
  function refresh() {
    open()
    if (disk) {
      const { files, stats } = disk.snapshot()
      reads += stats.sourceReads
      update(files)
    }
  }
  if (!disk)
    try {
      update(snapshot(files))
    } catch (e) {
      memory.close()
      throw e
    }
  function replace(rows) {
    open()
    valid(!disk, 'Cannot replace a repository snapshot from a request')
    update(snapshot(rows))
    return revision
  }
  function find(id) {
    const info = sessions.get(id)
    check(info, 'STALE', 'Unknown or expired context ID')
    return info
  }
  function keep(item) {
    const id = randomUUID()
    const bytes = Buffer.byteLength(item.text)
    while (sessions.size >= 16 || cacheBytes + bytes > 4 * inputLimit) {
      const first = sessions.keys().next().value
      if (!first) break
      cacheBytes -= sessions.get(first).bytes
      sessions.delete(first)
    }
    sessions.set(id, { ...item, bytes })
    cacheBytes += bytes
    return id
  }
  function compile({
    query,
    focusPath,
    maxTokens,
    hardMaxTokens: cap = hardMaxTokens,
    model = true,
    strategy = 'auto',
    base,
  } = {}) {
    valid(
      typeof query === 'string' && query.trim() && query.length <= 2048,
      'Expected a bounded code question',
    )
    valid(bounds(cap) && cap <= hardMaxTokens && typeof model === 'boolean', 'Cannot exceed host budget')
    valid(maxTokens === undefined || bounds(maxTokens), 'Invalid context budget')
    refresh()
    queries++
    const prior = base === undefined ? undefined : find(base)
    const selected = shortlist(data, graph, query, focusPath)
    const omittedFiles = data.length - selected.length
    const escalate = (reason) => ({
      status: 'escalate',
      mode: 'escalate',
      reason,
      text: '',
      tokens: 0,
      revision,
      omittedFiles,
    })
    if (!selected.length) return escalate('narrow-scope')
    const result = selectContext(selected, graph, {
      query,
      focusPath,
      encoding,
      maxTokens,
      hardMaxTokens: cap,
      model,
      strategy,
    })
    if (result.mode === 'escalate') return escalate(result.reason)
    if (result.mode === 'full' && omittedFiles) return escalate('narrow-scope')
    let text = result.text
    if (omittedFiles)
      text = '[Partial scope: ' + omittedFiles + ' other files outside this selection]\n' + text
    const tokens = count(text)
    if (tokens > cap) return escalate('hard-budget')
    const paths = [...new Set((result.mode === 'full' ? selected : result.spans).map((s) => s.path))]
    const item = { revision, text, paths, cap, omittedFiles }
    const out = {
      ...result,
      revision,
      omittedFiles,
      text,
      tokens,
      paths,
      status: 'compiled',
      transport: 'text',
    }
    if (prior && Buffer.byteLength(prior.text) <= 1048576 && Buffer.byteLength(text) <= 1048576) {
      const packet = packDelta(prior.text, text, { encoding })
      if (packet.mode === 'delta' && packet.tokens < tokens) {
        out.transport = packet.mode
        out.text = packet.text
        out.tokens = packet.tokens
        out.snapshotTokens = tokens
      }
    }
    out.id = keep(item)
    return out
  }
  function expand(id) {
    refresh()
    const item = find(id)
    check(item.revision === revision, 'STALE', 'Recompile after a source change')
    if (item.omittedFiles) return { status: 'escalate', reason: 'narrow-scope' }
    const text = fullContext(data),
      tokens = count(text)
    if (tokens > item.cap) return { status: 'escalate', reason: 'hard-budget' }
    return { status: 'compiled', mode: 'full', text, tokens, revision }
  }
  function observe(id) {
    refresh()
    valid(remember, 'Enable visit learning on the host')
    const item = find(id)
    check(item.revision === revision, 'STALE', 'Cannot record an outdated context')
    return memory.observe(item.paths)
  }
  function predict({ paths = [], limit = 5 } = {}) {
    refresh()
    return memory.predict({ paths, graph, limit })
  }
  async function answer(request, ask) {
    valid(typeof ask === 'function', 'Supply a host callback')
    valid(request?.base === undefined, 'Decode deltas at the receiving host before inference')
    const view = compile(request)
    if (view.status === 'escalate') return view
    const attempts = []
    async function send(v) {
      const reply = await ask({ query: request.query, text: v.text, mode: v.mode })
      valid(typeof reply?.needsFull === 'boolean', 'Expected a decision from the host')
      attempts.push({ mode: v.mode, tokens: v.tokens, usage: reply.usage ?? null })
      return reply
    }
    let reply = await send(view)
    if (reply.needsFull && view.mode !== 'full') {
      const full = expand(view.id)
      if (!full.text) return { ...full, attempts }
      reply = await send(full)
    }
    return reply.needsFull
      ? { status: 'escalate', reason: 'insufficient-context', attempts }
      : { status: 'completed', verified: false, answer: reply.answer, id: view.id, attempts }
  }
  function inspect({ name, path, limit = 20 } = {}) {
    refresh()
    valid(
      (name === undefined || typeof name === 'string') &&
        (path === undefined || typeof path === 'string') &&
        bounds(limit) &&
        limit <= 100,
      'Supply a name or source path and a result limit',
    )
    const matches = graph.symbols.filter(
      (s) =>
        (!path || s.path === path) && (!name || s.id === name || s.name === name || s.qualifiedName === name),
    )
    const symbols = structuredClone(matches.slice(0, limit))
    const ids = new Set(symbols.map((x) => x.id))
    const links = graph.edges.filter((e) => ids.has(e.from) || ids.has(e.to))
    return {
      revision,
      symbols,
      edges: structuredClone(links.slice(0, limit)),
      matched: matches.length,
      connections: links.length,
      diagnostics: structuredClone(graph.diagnostics.slice(0, limit)),
    }
  }
  function stats() {
    open()
    return {
      revision,
      queries,
      builds,
      reads,
      files: data?.length ?? 0,
      symbols: graph?.symbols.length ?? 0,
      edges: graph?.edges.length ?? 0,
      unresolved: graph?.unresolved.length ?? 0,
      diagnostics: graph?.diagnostics.length ?? 0,
      retained: sessions.size,
    }
  }
  return {
    compile,
    inspect,
    expand,
    answer,
    replace,
    observe,
    predict,
    stats,
    graph() {
      refresh()
      return structuredClone(graph)
    },
    close() {
      if (!closed) {
        closed = true
        memory.close()
        sessions.clear()
        data = graph = undefined
      }
    },
  }
}

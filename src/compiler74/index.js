import { check } from '../core.js'
import { createHash, randomUUID } from 'node:crypto'
import { meter } from '../v6/codec.js'
import { fullContext } from '../select73/index.js'
import { buildCodeGraph } from '../graph73/index.js'
import { createIndex } from '../index74/index.js'
import { callChains, rankGraph, enrichGraph } from '../links74/index.js'
import { createOptimizer } from '../optimizer74/index.js'
import { lineMap, mergeSpans, freshLines, planTransfer } from './transport.js'
export { planTransfer } from './transport.js'
export { createIndex, createOptimizer, callChains, rankGraph, enrichGraph }
const hash = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const valid = (x, why) => check(x, 'CONTEXT', why)
const positive = (n, m) => Number.isSafeInteger(n) && n >= 1 && n <= m

export function createBudgetCompiler({
  files,
  repository,
  project,
  remember = false,
  workers,
  backend,
  encoding = 'o200k_base',
  hardMaxTokens = 32768,
  costs,
  local,
  flash,
  strong,
  lsp = [],
  rates,
  minCache,
} = {}) {
  valid((files !== undefined) !== (repository !== undefined), 'Supply source files or a host repository')
  valid(Array.isArray(lsp) && lsp.length <= 3, 'Expected host LSP settings')
  const count = meter(encoding)
  const optimizer = createOptimizer({ encoding, hardMaxTokens, costs, local, flash, strong })
  const index = repository ? createIndex({ repository, project, remember, workers, backend }) : null
  let fixed,
    hybrid,
    closed = false
  const history = new Map()
  function open() {
    check(!closed, 'CLOSED', 'Compiler closed')
  }
  function replace(items) {
    open()
    valid(!index && Array.isArray(items) && items.length, 'Use an in-memory source set')
    const files = items.map((f) => ({ path: f?.path, text: f?.text }))
    const graph = buildCodeGraph(files)
    fixed = { files, graph, revision: hash(files) }
    hybrid = null
  }
  if (!index) replace(files)
  function current() {
    open()
    const s = index ? index.snapshot() : fixed
    valid(s.files.length, 'Empty source set')
    if (s.revision === hybrid?.revision) return hybrid
    return s
  }
  function from(id, s) {
    const record = history.get(id)
    check(record && record.revision === s.revision, 'STALE', 'Context expired or source changed')
    return record
  }
  function store(record) {
    const id = randomUUID()
    if (history.size >= 32) history.delete(history.keys().next().value)
    history.set(id, record)
    return id
  }
  function compile(q) {
    const s = current()
    valid(typeof q?.query === 'string' && q.query.trim(), 'A code question is required')
    const { query, focusPath, maxTokens, hardMaxTokens: cap = hardMaxTokens, strategy, disable, base } = q
    const prior = base === undefined ? null : from(base, s)
    const view = optimizer.select(s.files, s.graph, {
      query,
      focusPath,
      maxTokens,
      hardMaxTokens: cap,
      strategy,
      disable,
    })
    if (view.mode === 'escalate') return { ...view, status: 'escalate', revision: s.revision }
    const priorSpans = prior?.coverage ?? []
    const next = prior ? freshLines(lineMap(s.files), view.spans, priorSpans, count, cap) : null
    const id = store({
      revision: s.revision,
      view,
      coverage: mergeSpans(priorSpans.concat(next?.spans ?? view.spans)),
      cap,
    })
    const response = { ...view, id, revision: s.revision, status: 'compiled', transport: 'text' }
    if (next) {
      if (!next.complete && !next.spans.length) {
        history.delete(id)
        return { status: 'escalate', reason: 'hard-budget' }
      }
      Object.assign(response, next, { transport: 'append', base, selectedTokens: view.tokens })
    }
    return structuredClone(response)
  }
  function more(id, { path, start, end, radius = 16, all = false, maxTokens } = {}) {
    const s = current(),
      record = from(id, s),
      map = lineMap(s.files)
    valid(positive(radius, 2048) && typeof all === 'boolean', 'Invalid expansion')
    const cap = maxTokens ?? Math.min(1024, record.cap)
    valid(positive(cap, record.cap), 'Expansion exceeds host limit')
    let spans
    if (path !== undefined) {
      const f = map.get(path)
      valid(
        f && positive(start, f.starts.length) && positive(end, f.starts.length) && end >= start,
        'Unknown source range',
      )
      spans = [{ path, start, end }]
    } else if (all) {
      spans = [...map].map(([path, f]) => ({ path, start: 1, end: f.starts.length }))
    } else {
      spans = record.coverage.map((r) => ({
        path: r.path,
        start: Math.max(1, r.start - radius),
        end: Math.min(r.end + radius, map.get(r.path).starts.length),
      }))
    }
    const reply = freshLines(map, spans, record.coverage, count, cap)
    if (!reply.spans.length && !reply.complete) return { status: 'escalate', reason: 'line-over-budget' }
    const next = store({ ...record, coverage: mergeSpans(record.coverage.concat(reply.spans)) })
    return { ...reply, id: next, base: id, status: 'compiled', transport: 'append', revision: s.revision }
  }
  function feedback({ id, verified, success, reread }) {
    const r = from(id, current())
    return optimizer.feedback({ id: r.view.id, verified, success, reread })
  }
  async function enrich() {
    const initial = current()
    let graph = initial.graph
    const stats = []
    for (const config of lsp) {
      graph = await enrichGraph(graph, { ...config, files: initial.files })
      stats.push(graph.lsp)
    }
    check(current().revision === initial.revision, 'STALE', 'Source changed during analysis')
    hybrid = { ...initial, graph }
    return stats
  }
  // The host chooses how to validate a proposed result. A failed
  // independent check can request complete evidence exactly once.
  async function answer(q, ask, verify) {
    valid(
      typeof ask === 'function' && (!verify || typeof verify === 'function') && q?.base === undefined,
      'Expected host callbacks and a fresh question',
    )
    const view = compile(q)
    if (view.status === 'escalate') return view
    const attempts = []
    const send = async (text, mode) => {
      const reply = await ask({ query: q.query, text, mode })
      valid(typeof reply?.needsFull === 'boolean', 'Expected a host decision')
      const verified = Boolean(!reply.needsFull && verify && (await verify(reply.answer)) === true)
      attempts.push({ mode, tokens: count(text), usage: reply.usage ?? null, verified })
      return { ...reply, verified }
    }
    let reply = await send(view.text, view.mode)
    if ((reply.needsFull || (verify && !reply.verified)) && view.mode !== 'full') {
      const snapshot = current()
      const r = from(view.id, snapshot)
      const text = fullContext(snapshot.files)
      if (count(text) > r.cap) return { status: 'escalate', reason: 'hard-budget', attempts }
      reply = await send(text, 'full')
    }
    if (reply.needsFull || (verify && !reply.verified))
      return { status: 'escalate', reason: 'unverified', attempts }
    return { status: 'completed', id: view.id, answer: reply.answer, verified: reply.verified, attempts }
  }
  function disk() {
    open()
    valid(index, 'A host repository is required')
    return index
  }
  function observe(id) {
    const r = from(id, current())
    valid(remember, 'Visit learning is off')
    return disk().observe([...new Set(r.coverage.map((s) => s.path))])
  }
  return {
    compile,
    answer,
    more,
    replace,
    enrich,
    observe,
    feedback,
    rank: (options) => rankGraph(current().graph, options),
    chains: (options) => callChains(current().graph, options),
    predict: (options) => disk().predict(options),
    search: (query, options) => disk().searchParallel(query, options),
    prefetch: (options) => disk().prefetch(options),
    transfer: (previous, text, options = {}) => {
      open()
      const cap = options.maxTokens ?? hardMaxTokens
      valid(positive(cap, hardMaxTokens), 'Invalid token limit')
      return planTransfer(previous, text, {
        encoding,
        rates,
        minCache,
        cachedPrefix: options.cachedPrefix,
        maxTokens: cap,
      })
    },
    route: (id) => optimizer.route(from(id, current()).view),
    stats() {
      open()
      return { sessions: history.size, index: index?.stats(), hybrid: !!hybrid }
    },
    close() {
      if (!closed) {
        closed = true
        history.clear()
        index?.close()
        fixed = hybrid = null
      }
    },
  }
}

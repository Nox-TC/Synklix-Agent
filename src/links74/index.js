import { check } from '../core.js'
export { enrichGraph } from './lsp.js'

const valid = (ok) => check(ok, 'LINKS', 'Invalid graph or traversal options')
const within = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max
const tokens = (s) => new Set(s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu))
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0

function validate(graph) {
  valid(Array.isArray(graph?.symbols) && graph.symbols.length <= 50000 &&
    Array.isArray(graph.edges) && graph.edges.length <= 200000)
  const ids = new Map()
  for (const [i, s] of graph.symbols.entries()) {
    valid(typeof s?.id === 'string' && !ids.has(s.id) && typeof s.path === 'string' && typeof s.name === 'string')
    ids.set(s.id, i)
  }
  for (const e of graph.edges) valid(e && ids.has(e.from) && ids.has(e.to))
  return ids
}

function personalize(symbols, { query = '', focusId, focusPath, focusLine, seeds = [] }) {
  valid(typeof query === 'string' && query.length <= 2048 &&
    (focusId === undefined || typeof focusId === 'string') &&
    (focusPath === undefined || typeof focusPath === 'string') &&
    (focusLine === undefined || within(focusLine, 10000000)) &&
    Array.isArray(seeds) && seeds.length <= 256 && [...seeds].every((id) => typeof id === 'string'))
  const targets = new Set(seeds)
  const text = query.trim().toLowerCase(), terms = tokens(query)
  const weights = new Float64Array(symbols.length)
  let sum = 0
  for (const [i, s] of symbols.entries()) {
    let v = 0
    if (text) {
      const name = s.name.toLowerCase(), qualified = (s.qualifiedName ?? s.name).toLowerCase()
      if (text === name || text === qualified) v += 24
      else if (name.length >= 3 && text.includes(name)) v += 6
      const words = tokens(s.name)
      for (const word of words) if (terms.has(word)) v += 2 / words.size
      if (s.kind === 'module') {
        for (const word of tokens(s.path)) if (terms.has(word)) v += 0.4
      }
    }
    if (focusPath === s.path) {
      if (s.kind === 'module') v += 3
      else if (focusLine && s.start <= focusLine && focusLine <= s.end)
        v += 16 / (1 + Math.log2(1 + s.end - s.start))
      else if (!focusLine) v += 0.4
    }
    weights[i] = v
    sum += v
  }
  // Focus is a fixed share of the restart mass even in a very large project.
  for (const [i, s] of symbols.entries()) {
    if (targets.has(s.id)) weights[i] += (sum || 1) / targets.size
    if (focusId === s.id) weights[i] += 2 * (sum || 1)
  }
  sum = weights.reduce((a, b) => a + b, 0)
  return sum ? weights.map((v) => v / sum) : weights.fill(1 / symbols.length)
}

const weights = new Map([
  ['call', [1, 0.85]], ['extends', [0.85, 0.5]], ['implements', [0.8, 0.5]],
  ['reference', [0.45, 0.25]], ['import', [0.65, 0.35]], ['contains', [0.18, 0.12]],
])

export function rankGraph(graph, options = {}) {
  const ids = validate(graph)
  valid(options && typeof options === 'object' && !Array.isArray(options))
  const { limit = 50, includeCallers = true, damping = 0.82, iterations = 24 } = options
  valid(within(limit, 50000) && typeof includeCallers === 'boolean' &&
    Number.isFinite(damping) && damping >= 0 && damping < 1 && within(iterations, 64))
  const n = ids.size
  if (!n) return []
  const seed = personalize(graph.symbols, options)
  const arcs = new Map()
  const put = (a, b, weight) => {
    const key = a * n + b
    if (a !== b && (arcs.get(key) ?? 0) < weight) arcs.set(key, weight)
  }
  for (const edge of graph.edges) {
    const w = weights.get(edge.kind)
    if (!w) continue
    const a = ids.get(edge.from), b = ids.get(edge.to)
    put(a, b, w[0])
    if (includeCallers || edge.kind === 'contains') put(b, a, w[1])
  }
  const totals = new Float64Array(n)
  const from = new Uint32Array(arcs.size), to = new Uint32Array(arcs.size), p = new Float64Array(arcs.size)
  let j = 0
  for (const [key, w] of arcs) {
    from[j] = Math.floor(key / n)
    to[j] = key % n
    totals[from[j]] += w
    p[j++] = w
  }
  for (let i = 0; i < p.length; i++) p[i] *= damping / totals[from[i]]
  let score = seed.slice(), next = new Float64Array(n)
  for (let k = 0; k < iterations; k++) {
    let restart = 1 - damping
    for (let i = 0; i < n; i++) if (!totals[i]) restart += damping * score[i]
    for (let i = 0; i < n; i++) next[i] = restart * seed[i]
    for (let i = 0; i < p.length; i++) next[to[i]] += p[i] * score[from[i]]
    const previous = score
    score = next
    next = previous
  }
  return graph.symbols.map((s, i) => ({ ...s, seed: seed[i], score: score[i] }))
    .sort((a, b) => b.score - a.score || b.seed - a.seed || compare(a.id, b.id)).slice(0, limit)
}

export function callChains(graph, options = {}) {
  const nodes = validate(graph)
  valid(options && typeof options === 'object')
  const { id, direction = 'both', depth = 4, limit = 12 } = options
  valid(nodes.has(id) && ['callers', 'callees', 'both'].includes(direction) &&
    within(depth, 12) && within(limit, 256))
  function trace(reverse) {
    const neighbors = new Map()
    for (const e of graph.edges) {
      if (e.kind !== 'call') continue
      const a = reverse ? e.to : e.from, b = reverse ? e.from : e.to
      if (!neighbors.has(a)) neighbors.set(a, new Map())
      const targets = neighbors.get(a)
      if (!targets.has(b)) targets.set(b, e)
    }
    const result = []
    let budget = 8192
    function visit(ids, edges, cycle) {
      const current = ids.at(-1), outgoing = neighbors.get(current)
      if (cycle || edges.length === depth || !outgoing) {
        if (edges.length) result.push({
          direction: reverse ? 'callers' : 'callees',
          ids: reverse ? [...ids].reverse() : ids,
          edges: (reverse ? [...edges].reverse() : edges).map((e) => ({ ...e })),
          cycle, truncated: !!outgoing && !cycle,
        })
        return
      }
      for (const [target, e] of outgoing) {
        if (result.length >= limit || --budget < 0) break
        visit([...ids, target], [...edges, e], ids.includes(target))
      }
    }
    visit([id], [], false)
    return result
  }
  if (direction !== 'both') return trace(direction === 'callers')
  const before = trace(true), after = trace(false), result = []
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    if (before[i]) result.push(before[i])
    if (after[i]) result.push(after[i])
  }
  return result.slice(0, limit)
}

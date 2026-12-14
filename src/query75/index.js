import { check } from '../core.js'
import { meter } from '../v6/codec.js'
import { rankGraph } from '../links74/index.js'
import { lineMap, mergeSpans, render } from '../compiler74/transport.js'
import { interpretQuery, pieces } from './interpret.js'
export { interpretQuery }

const valid = (ok) => check(ok, 'GRAPH', 'Provide matching source files and graph records')
const span = ({ path, start, end }) => ({ path, start, end })

function sources(files, graph) {
  valid(Array.isArray(files) && files.length <= 8192 && Array.isArray(graph.edges) && graph.edges.length <= 200000)
  let bytes = 0
  for (const f of files) {
    valid(typeof f?.path === 'string' && typeof f.text === 'string' && f.text.isWellFormed() &&
      !/[\x00-\x1f]/.test(f.path))
    bytes += Buffer.byteLength(f.text)
    check(bytes <= 16777216, 'LIMIT', 'Source selection exceeds 16 MiB')
  }
  const map = lineMap(files)
  valid(map.size === files.length)
  const nodes = new Map()
  for (const s of graph.symbols) {
    if (s.kind === 'module' || !map.has(s.path)) continue
    valid(Number.isSafeInteger(s.start) && s.start >= 1 && Number.isSafeInteger(s.end) &&
      s.end >= s.start && s.end <= map.get(s.path).starts.length && !nodes.has(s.id))
    nodes.set(s.id, s)
  }
  return { map, nodes }
}

// An unambiguous quoted string may identify code without naming a declaration.
// A second occurrence cancels this hint, including one in the same file.
function literalOwner(map, nodes, intent) {
  const literals = intent.literals.filter((lit) => lit.length >= 3)
  if (literals.length !== 1) return
  const [literal] = literals
  let site
  for (const [path, { text, starts }] of map) {
    if (intent.focusPath && intent.focusPath !== path) continue
    const pos = text.indexOf(literal)
    if (pos < 0) continue
    if (site || text.indexOf(literal, pos + 1) >= 0) return
    let line = 1
    while (starts[line] <= pos) line++
    site = { path, line }
  }
  if (!site) return
  const owners = [...nodes.values()].filter((s) => s.path === site.path &&
    s.start <= site.line && site.line <= s.end).sort((a, b) => a.end - a.start - (b.end - b.start))
  if (owners.length && (owners.length === 1 || owners[0].start !== owners[1].start)) return owners[0]
}

function network(graph, nodes) {
  const outgoing = new Map(), incoming = new Map()
  function add(map, id, next, edge) {
    if (!map.has(id)) map.set(id, new Map())
    const group = map.get(id)
    if (!group.has(next) || (group.get(next).kind !== 'call' && edge.kind === 'call')) group.set(next, edge)
  }
  for (const edge of graph.edges) {
    valid(edge && typeof edge.kind === 'string')
    if (!['call', 'reference', 'extends', 'implements'].includes(edge.kind) ||
      edge.from === edge.to || !nodes.has(edge.from) || !nodes.has(edge.to)) continue
    add(outgoing, edge.from, edge.to, edge)
    add(incoming, edge.to, edge.from, edge)
  }
  return { outgoing, incoming }
}

// Follow a directed chain in either orientation, never an arbitrary path
// between siblings with a shared library or container.
function connect(from, to, { outgoing, incoming }) {
  for (const neighbors of [outgoing, incoming]) {
    const queue = [from], prev = new Map([[from, null]])
    let work = 0
    for (let i = 0; i < queue.length && work < 20000; i++) {
      const current = queue[i]
      for (const [next, edge] of neighbors.get(current) ?? []) {
        if (++work > 20000) break
        if (prev.has(next)) continue
        prev.set(next, { current, edge })
        if (next === to) {
          const path = []
          for (let id = to; id !== from; id = prev.get(id).current) {
            path.push(prev.get(id).edge)
            if (path.length > 8) return
          }
          return path.reverse()
        }
        queue.push(next)
      }
    }
  }
}

function evidence(graph, nodes, root, intent) {
  const { query, direction, seeds, kind } = intent
  const linked = kind === 'dependency'
  const explain = /\b(?:how|why|logic|algorithm|filter|exclude|prevent|behavior|before|after)\b/i.test(query)
  const records = new Map()
  function include(id) {
    if (!records.has(id)) records.set(id, { symbol: nodes.get(id), lines: new Set() })
  }
  function follow(e) {
    include(e.from)
    include(e.to)
    const { lines, symbol } = records.get(e.from)
    if (Number.isSafeInteger(e.line) && e.line >= symbol.start && e.line <= symbol.end) lines.add(e.line)
  }
  include(root.id)
  if (intent.focusLine && intent.focusLine >= root.start && intent.focusLine <= root.end)
    records.get(root.id).lines.add(intent.focusLine)
  if (!linked && !explain && kind !== 'change' && seeds.length <= 1) return [...records.values()]
  const net = network(graph, nodes)
  for (const target of seeds.slice(1)) {
    if (!nodes.has(target)) continue
    const path = connect(root.id, target, net)
    if (path) path.forEach(follow)
    else if (linked && /\b(?:connect|trace|between|chain|flow)\b/i.test(query)) return []
    else if (!linked && /\b(?:both|compare|versus)\b/i.test(query)) include(target)
  }
  const scores = new Map(rankGraph(graph, {
    query: intent.refined.slice(0, 2048), focusId: root.id, seeds, limit: 128,
  }).map((s) => [s.id, s.score]))
  const dirs = (linked && direction !== 'callees') || kind === 'change' ? [net.incoming] : []
  if (direction !== 'callers' || !linked) dirs.push(net.outgoing)
  const depth = linked && direction === 'both' ? 4 : explain ? 2 : 1
  const candidates = []
  for (const neighbors of dirs) {
    const seen = new Set([root.id])
    let previous = [root.id], work = 0
    for (let i = 1; i <= depth && previous.length; i++) {
      const round = []
      for (const from of previous) {
        for (const [id, edge] of neighbors.get(from) ?? []) {
          if (++work > 8192) break
          if (seen.has(id)) continue
          seen.add(id)
          const s = nodes.get(id)
          const lexical = pieces(s.name).some((term) => intent.keywords.includes(term))
          const score = (scores.get(id) ?? 0) + (edge.kind === 'call' ? 1 : 0) +
            (lexical ? 2 : 0) + (s.path !== root.path && linked ? 0.4 : 0)
          round.push({ edge, id, score, hop: i })
        }
      }
      round.sort((a, b) => b.score - a.score)
      const best = round.slice(0, linked ? 8 : 3)
      candidates.push(...best)
      previous = best.map((x) => x.id)
    }
  }
  candidates.sort((a, b) => a.hop - b.hop || b.score - a.score)
  for (const { edge } of candidates) {
    if (records.size >= (linked ? 12 : 5)) break
    follow(edge)
  }
  return [...records.values()]
}

export function dependencyView(files, graph, options = {}) {
  const { query, focusPath, maxTokens = 1400, encoding = 'o200k_base' } = options
  check(Number.isSafeInteger(maxTokens) && maxTokens > 0 && maxTokens <= 131072, 'BUDGET', 'Invalid context limit')
  const intent = interpretQuery(query, graph, { focusPath })
  if (intent.ambiguous || intent.kind === 'completion') return null
  const { map, nodes } = sources(files, graph)
  const literalFirst = intent.match === 'identifier' && intent.confidence < 0.8 &&
    intent.literals.some((lit) => /\s/.test(lit))
  const literal = !intent.focusId || literalFirst ? literalOwner(map, nodes, intent) : undefined
  const root = literal ?? nodes.get(intent.focusId)
  if (!root) return null
  const records = evidence(graph, nodes, root, intent)
  const linked = intent.kind === 'dependency'
  if (!records.length || (linked && records.length < 2)) return null
  const count = meter(encoding)
  let best
  function attempt(ranges) {
    const spans = mergeSpans(ranges)
    const text = render(map, spans)
    if (text.length > 524288 || (typeof encoding !== 'function' &&
      /(?:[\p{L}\p{M}]{1025}|[^\p{L}\p{M}\p{N}\s]{1025}|\s{1025})/u.test(text))) return false
    const tokens = count(text)
    if (tokens > maxTokens) return false
    best = { text, spans, tokens }
    return true
  }
  const full = records.map((r) => span(r.symbol))
  if (!attempt(full)) {
    const required = linked ? Math.max(2, records.findLastIndex((r) => intent.seeds.includes(r.symbol.id)) + 1) : 1
    const minimal = records.slice(0, required).flatMap(({ symbol: s, lines }) => [
      { path: s.path, start: s.start, end: s.start },
      ...[...lines].map((line) => ({ path: s.path, start: line, end: line })),
    ])
    if (!attempt(minimal)) return null
    for (const [i, { symbol: s, lines }] of records.entries()) {
      if (attempt([...best.spans, full[i]])) continue
      const around = [...lines].slice(0, 3).map((n) => ({
        path: s.path, start: Math.max(s.start, n - 2), end: Math.min(s.end, n + 2),
      }))
      attempt([...best.spans, { path: s.path, start: s.start, end: Math.min(s.start + 2, s.end) }, ...around])
    }
  }
  const included = records.filter(({ symbol: s }) =>
    best.spans.some((r) => r.path === s.path && r.start <= s.start && r.end >= s.start))
  if (linked && /\b(?:across files|cross[- ]file|another (?:module|file))\b/i.test(query) &&
    new Set(included.map((r) => r.symbol.path)).size < 2) return null
  return { ...best, focusId: root.id, kind: intent.kind, symbols: included.map((r) => r.symbol.id),
    complete: full.every((s) => best.spans.some((r) => r.path === s.path && r.start <= s.start && r.end >= s.end)) }
}

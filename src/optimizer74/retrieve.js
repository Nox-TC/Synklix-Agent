import { check } from '../core.js'
import { lineStarts } from '../compress72/evidence.js'
import { locate } from '../select73/rank.js'
import { scoreWindow } from '../ranker73/index.js'
import { rankGraph, callChains } from '../links74/index.js'

export function index(files, graph) {
  const sources = new Map(),
    byPath = new Map(),
    byId = new Map()
  for (const { path, text } of files) {
    const starts = lineStarts(text.replace(/[\u2028\u2029]/g, '\n'))
    if (!starts.length) starts.push(0)
    const lines = starts.map((start, i) => text.slice(start, starts[i + 1]).trimEnd())
    sources.set(path, { path, text, starts, lines, index: sources.size })
    byPath.set(path, [])
  }
  check(Array.isArray(graph?.symbols) && Array.isArray(graph.edges), 'GRAPH', 'Provide a source graph')
  for (const symbol of graph.symbols) {
    const file = sources.get(symbol?.path)
    if (!file) continue
    const { id, name, kind, start, end } = symbol
    check(
      typeof id === 'string' &&
        typeof name === 'string' &&
        typeof kind === 'string' &&
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start > 0 &&
        end >= start &&
        end <= file.lines.length + 1,
      'GRAPH',
      'Refresh graph for the supplied source',
    )
    if (start > file.lines.length) continue
    const entry = { ...symbol, end: Math.min(end, file.lines.length) }
    byPath.get(file.path).push(entry)
    byId.set(id, entry)
  }
  return { sources, byPath, byId }
}

export function render(sources, ranges) {
  const spans = []
  for (const { path, start, end } of ranges
    .slice()
    .sort((a, b) => sources.get(a.path).index - sources.get(b.path).index || a.start - b.start)) {
    const prev = spans.at(-1)
    if (prev?.path === path && start <= prev.end + 1) prev.end = Math.max(prev.end, end)
    else spans.push({ path, start, end })
  }
  const text = spans
    .map(({ path, start, end }) => {
      const f = sources.get(path)
      return '[' + path + ' L' + start + '-' + end + ']\n' + f.text.slice(f.starts[start - 1], f.starts[end])
    })
    .join('\n')
  return { spans, text }
}

export function retrieve(data, graph, { query, kind, focusPath, enabled, offer }) {
  const { sources, byPath, byId } = data
  const completion = kind === 'completion'
  const { roots, hits, reason } = locate(
    sources,
    byPath,
    query,
    completion ? 'completion' : 'lookup',
    focusPath,
    enabled('ranker') ? scoreWindow : null,
  )
  if (!roots) return reason
  const around = (file, n, r) => ({
    path: file.path,
    start: Math.max(1, n - r),
    end: Math.min(file.lines.length, n + r),
  })
  const span = (s) => ({ path: s.path, start: s.start, end: s.end })
  const explicit = new Set(
    (query.match(/[\w$]+(?:\.[\w$]+)*/g) ?? []).filter((s) => /[_.]|[a-z][A-Z]/.test(s)),
  )
  const named = hits.find(
    (h) =>
      h.symbol &&
      h.n === h.symbol.start &&
      (explicit.has(h.symbol.name) || explicit.has(h.symbol.qualifiedName)),
  )
  const primary = roots.find((h) => h.edit || h.pinned) ?? named ?? roots[0]
  if (enabled('line')) {
    if (kind === 'lookup') {
      const qualified = [...explicit].filter((s) => s.includes('.')).slice(0, 6)
      for (const file of sources.values()) {
        if (focusPath && file.path !== focusPath) continue
        const i = qualified.length
          ? file.lines.findIndex(
              (line) => qualified.some((s) => line.includes(s)) && /=\s*(?:async\s+)?function\b/.test(line),
            )
          : -1
        if (i >= 0) offer('line', render(sources, [around(file, i + 1, 28)]), 'qualified', 0.94)
        if (i >= 0) break
      }
      if (named && named.symbol.end - named.symbol.start <= 100)
        offer('line', render(sources, [span(named.symbol)]), 'named-body', 0.94)
    }
    const selected = [
      primary,
      ...hits
        .slice(0, 16)
        .filter((h) => h !== primary && (h.literal || h.pinned || h.decl || h.matches.length >= 2)),
    ].slice(0, 5)
    for (const radius of completion ? [8, 20, 36] : [3, 8, 16]) {
      const ranges = []
      for (const h of selected.slice(0, radius < 8 ? 1 : radius < 16 ? 3 : 5)) {
        const s = h.symbol
        if (s && s.kind !== 'module' && s.end - s.start <= radius * 3) ranges.push(span(s))
        else {
          ranges.push(around(h.file, h.n, radius))
          if (s && s.kind !== 'module') {
            ranges.push(around(h.file, s.start, 1))
            if (h.n === s.start || completion) ranges.push(around(h.file, s.end, Math.min(5, radius)))
          }
        }
      }
      const exact = primary.pinned || primary.literal || primary.edit || primary.decl
      const whole =
        primary.symbol &&
        ranges.some(
          (r) =>
            r.path === primary.file.path && r.start <= primary.symbol.start && r.end >= primary.symbol.end,
        )
      const confidence =
        kind === 'dependency'
          ? 0.05
          : whole && exact && primary.symbol.kind !== 'variable'
            ? 0.86
            : primary.edit || primary.pinned
              ? 0.72
              : primary.literal
                ? 0.62
                : radius >= 8
                  ? 0.38
                  : 0.16
      offer('line', render(sources, ranges), reason, confidence)
    }
  }
  if (enabled('chain') && sources.size > 1 && graph.symbols.length) {
    const ranking = rankGraph(graph, { query: query.slice(0, 2048), focusPath, limit: 32 })
    const root = primary.symbol?.kind !== 'module' ? primary.symbol?.id : undefined
    const seed = root ?? ranking.find((r) => byId.has(r.id) && byId.get(r.id).kind !== 'module')?.id
    if (seed) {
      const chains = callChains(graph, { id: seed, direction: 'both', depth: 4, limit: 12 })
      const seen = new Set(),
        ranges = []
      const append = (id) => {
        const s = byId.get(id)
        if (!s || s.kind === 'module' || seen.has(id)) return
        seen.add(id)
        ranges.push(span(s))
      }
      append(seed)
      for (const chain of chains) for (const id of chain.ids) append(id)
      const linked = new Set(ranges.map((s) => s.path)).size > 1
      if (linked) offer('chain', render(sources, ranges), 'call-chain', 0.66)
      for (const r of ranking.slice(0, 8)) append(r.id)
      if (new Set(ranges.map((s) => s.path)).size > 1)
        offer('chain', render(sources, ranges), 'graph-rank', linked ? 0.78 : 0.34)
    }
  }
  return reason
}

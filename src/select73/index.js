import { check } from '../core.js'
import { meter } from '../v6/codec.js'
import { lineStarts } from '../compress72/evidence.js'
import { scoreWindow } from '../ranker73/index.js'
import { inferStrategy, locate } from './rank.js'

function sources(files) {
  check(Array.isArray(files) && files.length && files.length <= 1024, 'LIMIT', 'Provide 1–1,024 sources')
  const map = new Map()
  let bytes = 0, lines = 0
  for (const file of files) {
    const { path, text } = file ?? {}
    check(typeof path === 'string' && path.trim() && path.isWellFormed() && path.length <= 1024 &&
      !/[\x00-\x1f]/.test(path) && !map.has(path) && typeof text === 'string' && text.isWellFormed(),
      'SOURCE', 'Expected unique file paths and well-formed source text')
    bytes += Buffer.byteLength(text)
    check(bytes <= 2097152, 'LIMIT', 'Source exceeds 2 MiB')
    const starts = lineStarts(text.replace(/[\u2028\u2029]/g, '\n'))
    if (!starts.length) starts.push(0)
    lines += starts.length
    check(lines <= 150000, 'LIMIT', 'Too many source lines')
    map.set(path, { path, text, starts, index: map.size,
      lines: starts.map((a, i) => text.slice(a, starts[i + 1]).replace(/[\r\n\u2028\u2029]+$/, '')) })
  }
  return map
}

const whole = (files) => [...files.values()].map(({ path, text }) => '[' + path + ']\n' + text).join('\n')
export function fullContext(files) {
  return whole(sources(files))
}

function render(files, ranges) {
  const spans = []
  for (const { path, start, end } of ranges.slice().sort((a, b) =>
    files.get(a.path).index - files.get(b.path).index || a.start - b.start)) {
    const prev = spans.at(-1)
    if (prev?.path === path && prev.end + 1 >= start) prev.end = Math.max(prev.end, end)
    else spans.push({ path, start, end })
  }
  const text = spans.map(({ path, start, end }) => {
    const { starts, text } = files.get(path)
    return '[' + path + ' L' + start + '-' + end + ' of ' + starts.length + ']\n' +
      text.slice(starts[start - 1], starts[end])
  }).join('\n')
  return { text, spans }
}

function graphIndex(files, graph) {
  check(Array.isArray(graph?.symbols) && Array.isArray(graph.edges), 'GRAPH', 'Provide a source graph')
  const byPath = new Map([...files.keys()].map((path) => [path, []]))
  const byId = new Map()
  for (const s of graph.symbols) {
    if (!byPath.has(s?.path)) continue
    const n = files.get(s.path).lines.length
    check(typeof s.name === 'string' && typeof s.id === 'string' && typeof s.kind === 'string' &&
      Number.isSafeInteger(s.start) && s.start >= 1 && s.start <= n && Number.isSafeInteger(s.end) &&
      s.start <= s.end && s.end <= n + 1, 'GRAPH', 'Refresh the graph for these sources')
    const entry = { ...s, end: Math.min(s.end, n) }
    byPath.get(s.path).push(entry)
    byId.set(s.id, entry)
  }
  return { byPath, byId }
}

function dependencies(files, graph, byId, roots, strategy) {
  const ids = new Set(roots.map((h) => h.symbol?.id).filter(Boolean))
  const around = []
  const seen = new Set(ids)
  for (const e of graph.edges) {
    if (!['call', 'reference', 'extends', 'import'].includes(e.kind)) continue
    const out = ids.has(e.from)
    const caller = strategy === 'change' && ids.has(e.to)
    if (!out && !caller) continue
    const s = byId.get(out ? e.to : e.from)
    if (!s || seen.has(s.id)) continue
    const n = caller && !out && Number.isInteger(e.line) ? e.line : s.start
    const file = files.get(s.path)
    if (n < 1 || n > file.lines.length || (s.kind === 'module' && out)) continue
    seen.add(s.id)
    around.push({ file, n, symbol: s.kind === 'module' ? undefined : s, caller: caller && !out })
  }
  return around.sort((a, b) => Number(a.caller) - Number(b.caller))
}

function windows(hits, radius, byId) {
  const ranges = []
  for (const { file, symbol, n } of hits) {
    const add = (a, b) => ranges.push({
      path: file.path, start: Math.max(1, a), end: Math.min(file.lines.length, b),
    })
    if (!symbol) {
      add(n - radius, n + radius)
      continue
    }
    const parent = byId.get(symbol.parent)
    if (parent?.kind === 'class' && parent.path === file.path) add(parent.start, parent.start)
    if (symbol.end - symbol.start <= 6 * radius) {
      add(symbol.start - Math.min(2, radius), symbol.end)
    } else {
      add(symbol.start, symbol.start + Math.min(radius, 3))
      add(n - radius, n + radius)
      if (n === symbol.start) add(symbol.end - radius, symbol.end)
    }
  }
  return ranges
}

export function selectContext(files, graph, {
  query = '', focusPath, maxTokens, hardMaxTokens = Infinity, encoding = 'o200k_base',
  strategy = 'auto', model = true,
} = {}) {
  const map = sources(files)
  check(typeof query === 'string' && query.length <= 4096 && query.isWellFormed() &&
    (focusPath === undefined || map.has(focusPath)) && typeof model === 'boolean' &&
    ['lookup', 'change', 'completion', 'auto'].includes(strategy), 'REQUEST', 'Invalid source selection')
  if (strategy === 'auto') strategy = inferStrategy(query)
  const target = maxTokens === undefined ? { lookup: 512, completion: 768, change: 1024 }[strategy] : maxTokens
  check(Number.isSafeInteger(target) && target > 0 && (hardMaxTokens === Infinity ||
    (Number.isSafeInteger(hardMaxTokens) && hardMaxTokens > 0)), 'BUDGET', 'Invalid selection budget')
  const limit = Math.min(target, hardMaxTokens)
  const count = meter(encoding)
  const full = whole(map)
  // Avoid quadratic pair merging in the bundled tokenizers on generated blobs.
  check(typeof encoding === 'function' ||
    !/(?:[\p{L}\p{M}\p{N}]{1025}|[^\p{L}\p{M}\p{N}\s]{1025}|\s{1025})/u.test(full),
    'LIMIT', 'Split long generated runs or supply a bounded token meter')
  const fullTokens = count(full)
  const info = { fullTokens, strategy, model }
  function escalate(reason, requiredTokens) {
    return { ...info, mode: 'escalate', reason: 'hard-cap', fallbackReason: reason,
      requiredTokens, tokens: 0, spans: [], text: '' }
  }
  function fallback(reason) {
    if (fullTokens > hardMaxTokens) return escalate(reason, fullTokens)
    const spans = [...map.values()].map((f) => ({ path: f.path, start: 1, end: f.lines.length }))
    return { ...info, mode: 'full', reason, spans, tokens: fullTokens, text: full }
  }
  if (fullTokens <= Math.min(limit, 256)) return fallback('short')
  if (/\b(entire|whole|all)\s+(files?|sources?|functions?|modules?|codebase|repository)\b/i.test(query))
    return fallback('broad')
  const { byPath, byId } = graphIndex(map, graph)
  const { reason, roots, hits } = locate(map, byPath, query, strategy, focusPath, model ? scoreWindow : null)
  if (!roots) return fallback(reason)
  const related = dependencies(map, graph, byId, roots, strategy)
  const required = [...roots, ...related.slice(0, strategy === 'change' ? 4 : 2)]
  const radius = { lookup: 8, completion: 16, change: 12 }[strategy]
  function measure(ranges) {
    const view = render(map, ranges)
    return { ...view, tokens: count(view.text) }
  }
  let best = measure(windows(required, radius, byId))
  for (let r = Math.floor(radius / 2); best.tokens > limit && r >= 1; r = Math.floor(r / 2))
    best = measure(windows(required, r, byId))
  if (best.tokens > hardMaxTokens)
    return fullTokens <= hardMaxTokens ? fallback('coverage') : escalate(reason, Math.min(fullTokens, best.tokens))
  // Optional dependencies, callers and distinct matching sites can fill the
  // remaining allowance. Always price the merged envelope, including labels.
  const optional = [...related, ...hits.filter((h) => h.literal || h.matches.length >= 2)]
  let trials = 0
  for (const h of optional) {
    if (best.tokens >= limit || trials >= 12) break
    if (best.spans.some((s) => s.path === h.file.path && s.start <= h.n && h.n <= s.end)) continue
    trials++
    const trial = measure([...best.spans, ...windows([h], 4, byId)])
    if (trial.tokens <= limit) best = trial
  }
  if (fullTokens <= hardMaxTokens && best.tokens >= fullTokens * 0.9) return fallback('coverage')
  return { ...info, ...best, mode: 'focused', reason }
}

import { randomUUID } from 'node:crypto'
import { check } from '../core.js'
import { meter } from '../v6/codec.js'
import { fullContext } from '../select73/index.js'
import { createOptimizer } from '../optimizer74/index.js'
import { interpretQuery, dependencyView } from '../query75/index.js'
import { pieces } from '../query75/interpret.js'
import { lineMap, mergeOrderedSpans, render } from '../compiler74/transport.js'
import { createPolicy } from '../session75/select.js'
import { predictContext76 } from '../model76/index.js'

const valid = (x) => check(x, 'REQUEST', 'Invalid adaptive source request')
const cap = (x) => Number.isSafeInteger(x) && x > 0 && x <= 131072
const language = (p) => (/\.pyi?$/.test(p) ? 'python' : /\.[cm]?tsx?$/.test(p) ? 'typescript' : 'javascript')
const broad = /\b(?:entire|whole|all)\s+(?:files?|sources?|modules?|codebase|repository)\b/i
const mark = /\b(?:MISSING_LINE|MISSING_CODE|FILL_HERE|MASKED_LINE)\b|<\|?(?:mask|hole|cursor)/i
const coordinate = /\b(?:line\s+|L)(\d+)\b/i
const lineText = (src, i) => src.text.slice(src.starts[i], src.starts[i + 1])
function expand(map, path, line, radius) {
  const n = map.get(path).starts.length
  return { path, start: Math.max(line - radius, 1), end: Math.min(line + radius, n) }
}

// Distinctive whole identifiers and literals outrank incidental prose matches.
// Limit the number of neighborhoods so a repeated term cannot flood the view.
function evidence(map, graph, intent, query, focusPath) {
  const mentions = new Set((query.match(/[A-Za-z_$][\w$]*/g) ?? []).filter((s) => s.length > 2))
  const identifiers = new Set(
    [...mentions].filter((s) => /[a-z][A-Z]|_|\$|\d/.test(s) || intent.literals.includes(s)),
  )
  const terms = new Set(intent.keywords)
  const symbols = new Map(graph.symbols.map((s) => [s.id, s]))
  const priors = new Map()
  const add = (path, n, weight) => {
    if (!map.has(path) || n < 1 || n > map.get(path).starts.length) return
    const key = path + '\0' + n
    if (!priors.has(key)) priors.set(key, { path, line: n, weight: 0 })
    priors.get(key).weight += weight
  }
  for (const id of intent.seeds) {
    const s = symbols.get(id)
    if (s) add(s.path, s.start, mentions.has(s.name) ? 15 : 6)
  }
  for (const edge of graph.edges) {
    if (edge.kind === 'contains') continue
    if (!intent.seeds.includes(edge.from) && !intent.seeds.includes(edge.to) && !identifiers.has(edge.name))
      continue
    const s = symbols.get(edge.to)
    if (s && edge.path !== s.path) {
      add(edge.path, edge.line, 10)
      add(s.path, s.start, 10)
    }
  }
  const ranks = []
  for (const [path, src] of map) {
    if (focusPath && focusPath !== path && intent.kind !== 'dependency') continue
    const lines = []
    for (let i = 0; i < src.starts.length; i++) {
      const line = lineText(src, i)
      let weight = priors.get(path + '\0' + (i + 1))?.weight ?? 0
      for (const word of new Set(line.match(/[A-Za-z_$][\w$]*/g) ?? []))
        if (identifiers.has(word)) weight += 8
        else if (mentions.has(word) && terms.has(word.toLowerCase())) weight += 4
      for (const word of new Set(pieces(line))) if (terms.has(word)) weight++
      for (const lit of intent.literals) if (lit.length >= 3 && line.includes(lit)) weight += 6
      if (/^\s*(?:import\b|from\s|\/\/|#|\*)/.test(line)) weight *= 0.35
      if (weight) lines.push({ path, line: i + 1, weight })
    }
    const picked = []
    for (const x of lines.sort((a, b) => b.weight - a.weight)) {
      if (!picked.some((y) => Math.abs(y.line - x.line) <= 5)) picked.push(x)
      if (picked.length === 4) break
    }
    if (picked.length) ranks.push(picked)
  }
  return ranks.sort((a, b) => b[0].weight - a[0].weight)
}

export function createSelector76({ encoding = 'o200k_base', hardMaxTokens = 32768, omit } = {}) {
  valid(cap(hardMaxTokens) && [undefined, 'classic', 'links', 'lexical', 'model', 'anchor'].includes(omit))
  const count = meter(encoding),
    prior = createOptimizer({ encoding, hardMaxTokens }),
    modules = createPolicy({ encoding, hardMaxTokens })
  return function select(files, graph, request = {}) {
    const { query, focusPath, editPath, maxTokens, hardMaxTokens: host = hardMaxTokens } = request
    valid(
      typeof query === 'string' &&
        query.trim() &&
        query.length <= 4096 &&
        query.isWellFormed() &&
        cap(host) &&
        host <= hardMaxTokens,
    )
    valid(maxTokens === undefined || cap(maxTokens))
    const limit = Math.min(host, maxTokens ?? host)
    valid(
      Array.isArray(files) &&
        files.length &&
        [focusPath, editPath].every(
          (x) => x === undefined || (typeof x === 'string' && x && files.some((f) => f.path === x)),
        ),
    )
    const full = fullContext(files)
    check(
      typeof encoding === 'function' ||
        !/(?:[\p{L}\p{M}\p{N}]{1025}|[^\p{L}\p{M}\p{N}\s]{1025}|\s{1025})/u.test(full),
      'LIMIT',
      'Split unusually long input runs',
    )
    const total = count(full)
    const intent = interpretQuery(query, graph, { focusPath: editPath ?? focusPath })
    const map = lineMap(files)
    const holes = []
    if (!editPath)
      for (const [path, s] of map)
        if (!focusPath || path === focusPath) {
          for (let i = 0; i < s.starts.length && holes.length < 2; i++)
            if (mark.test(lineText(s, i))) holes.push({ path, line: i + 1 })
        }
    const n = Number(coordinate.exec(query)?.[1] ?? intent.focusLine)
    const location = focusPath ?? intent.focusPath
    const anchor =
      holes.length === 1
        ? holes[0]
        : location && n > 0 && n <= map.get(location)?.starts.length
          ? { path: location, line: n }
          : null
    const kind = editPath ? 'change' : holes.length === 1 ? 'completion' : intent.kind
    const group = {
      kind,
      files: files.length,
      fullTokens: total,
      language: language(location ?? files[0].path),
    }
    const risk = (strategy, tokens) =>
      omit === 'model'
        ? { reread: 0.35, error: 0.1, sufficiency: 0.55 }
        : predictContext76({ ...group, strategy, tokens })
    const probe = risk('line', Math.min(total, 400))
    const size = kind === 'completion' ? 740 : kind === 'change' ? 1150 : kind === 'dependency' ? 820 : 400
    const target = Math.min(limit, Math.round(size * (0.8 + probe.reread * 0.7 + probe.error)))
    const choices = []
    const force = broad.test(query)
    const multi = kind === 'dependency' && files.length > 1
    const whole = files.map((f) => ({ path: f.path, start: 1, end: map.get(f.path).starts.length }))
    function add(spans, strategy, reason, confidence, text) {
      if (!spans?.length) return
      if (multi && strategy !== 'full' && new Set(spans.map((s) => s.path)).size < 2) return
      if (
        omit !== 'anchor' &&
        anchor &&
        strategy !== 'full' &&
        !spans.some((s) => s.path === anchor.path && s.start <= anchor.line && s.end >= anchor.line)
      )
        return
      const merged = mergeOrderedSpans(spans)
      text ??= render(map, merged)
      if (choices.some((c) => c.text === text)) return
      const tokens = strategy === 'full' ? total : count(text)
      if (!text || tokens > limit) return
      const p = risk(strategy, tokens)
      const penalty =
        strategy === 'full'
          ? 0
          : (1 - confidence) * total * (0.75 + p.reread) +
            p.error * Math.min(total, 2000) +
            Math.max(0, tokens - target) * 0.25
      choices.push({
        spans: merged,
        text,
        tokens,
        strategy,
        reason,
        objective: tokens + penalty,
        sufficiency: p.sufficiency,
        errorProbability: p.error,
        rereadProbability: p.reread,
      })
    }
    if (total <= limit) add(whole, 'full', 'baseline', 1, full)
    if (!force) {
      if (editPath) {
        const result = modules.select(files, graph, { query, editPath, hardMaxTokens: limit })
        if (result.mode === 'focused') add(result.spans, 'graph', 'named-body', 0.97, result.text)
      } else if (omit !== 'anchor' && anchor && !multi) {
        const { path, line } = anchor
        const context = graph.symbols
          .filter((s) => s.path === path && s.kind !== 'module' && s.start <= line && s.end >= line)
          .sort((a, b) => a.end - a.start - (b.end - b.start))[0]
        const radius = kind === 'change' ? 30 : kind === 'completion' ? 21 : 8
        for (const width of [...new Set([radius, Math.floor(radius / 2), 3, 0])]) {
          const spans = [expand(map, path, line, width)]
          if (width > 3 && context && context.start < spans[0].start)
            spans.push(expand(map, path, context.start, 1))
          add(
            spans,
            'line',
            holes.length === 1 ? 'marker' : 'line',
            width === radius ? 0.95 : width > 3 ? 0.65 : 0.12,
          )
          if (choices.some((x) => x.strategy === 'line')) break
        }
      } else {
        const classic = prior.select(files, graph, {
          query,
          focusPath,
          hardMaxTokens: limit,
          maxTokens: target,
        })
        const symbol = graph.symbols.find((s) => s.id === intent.focusId)
        const declaration = /\b(declar\w+|defin\w+|signature|header|named)\b/i.test(query)
        const literal = symbol && query.includes(symbol.name) && !intent.ambiguous
        const named = literal && declaration && !multi
        if (named) add([expand(map, symbol.path, symbol.start, 3)], 'line', 'declaration', 0.99)
        if (omit !== 'classic' && classic.mode === 'focused')
          add(
            classic.spans,
            classic.strategy,
            classic.reason,
            named ? 0.91 : multi ? 0.7 : kind === 'change' ? 0.62 : 0.72,
            classic.text,
          )
        if (omit !== 'links' && !named && kind !== 'completion') {
          const linked = dependencyView(files, graph, { query, focusPath, maxTokens: target, encoding })
          if (linked)
            add(
              linked.spans,
              multi ? 'chain' : 'graph',
              'call-chain',
              linked.complete && literal ? 0.96 : multi ? 0.75 : 0.42,
              linked.text,
            )
        }
        if (omit !== 'lexical' && !named && (!intent.ambiguous || multi)) {
          const ranks = evidence(map, graph, intent, query, focusPath)
          if (ranks.length) {
            const selected = ranks.slice(0, multi ? 4 : 1)
            for (const radius of [kind === 'change' ? 18 : multi ? 7 : 6, 3]) {
              const spans = selected.flatMap((list) =>
                list
                  .filter((x) => x.weight >= Math.min(5, list[0].weight * 0.33))
                  .slice(0, multi ? 3 : 4)
                  .map((x) => expand(map, x.path, x.line, radius)),
              )
              const confidence = ranks[0][0].weight >= 7 ? 0.9 : 0.6
              add(spans, multi ? 'chain' : 'line', 'lexical', confidence - (radius === 3 ? 0.28 : 0))
            }
          }
        }
      }
    }
    const best = choices.sort((a, b) => a.objective - b.objective)[0]
    const meta = {
      id: randomUUID(),
      target,
      kind,
      fullTokens: total,
      route: 'local',
      alternatives: choices.map(({ strategy, reason, tokens, objective }) => ({
        strategy,
        reason,
        tokens,
        objective,
      })),
    }
    if (!best)
      return {
        ...meta,
        status: 'escalate',
        mode: 'escalate',
        reason: 'hard-cap',
        strategy: 'none',
        spans: [],
        text: '',
        tokens: 0,
        complete: false,
      }
    return {
      ...meta,
      ...best,
      status: 'compiled',
      mode: best.strategy === 'full' ? 'full' : 'focused',
      fallback: best.strategy === 'full',
      complete: true,
    }
  }
}

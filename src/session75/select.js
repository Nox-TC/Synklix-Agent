import { check } from '../core.js'
import { fullContext } from '../select73/index.js'
import { interpretQuery, dependencyView } from '../query75/index.js'
import { predictContext } from '../model75/index.js'
import { createOptimizer } from '../optimizer74/index.js'
import { meter } from '../v6/codec.js'
import { lineMap, render, mergeSpans } from '../compiler74/transport.js'
import { randomUUID } from 'node:crypto'

const valid = (ok) => check(ok, 'REQUEST', 'Invalid context policy')
const bounded = (x, max = 131072) => Number.isSafeInteger(x) && x > 0 && x <= max
const flags = ['refinement', 'linked', 'v3', 'adaptive', 'history', 'neighborhood']
const lang = (p) => (/\.pyi?$/.test(p) ? 'python' : /\.([cm]?ts|tsx)$/.test(p) ? 'typescript' : 'javascript')

// Retain the complete edit target, mentioned siblings and referenced imports.
// This policy is for a known edit location, not for untrusted path discovery.
function editing(files, graph, path, query, cap, count) {
  const include = new Set([path])
  const names = new Set(query.toLowerCase().match(/[\w$]+/g) ?? [])
  for (const s of graph.symbols) {
    if (names.has(s.name.toLowerCase()) && s.name.length > 3) include.add(s.path)
  }
  for (const f of files) {
    const key = f.path
      .split('/')
      .at(-1)
      .replace(/\.[^.]+$/, '')
    if (names.has(key.toLowerCase()) || query.includes(f.path)) include.add(f.path)
  }
  const lookup = new Map(graph.symbols.map((s) => [s.id, s.path]))
  let changed = true
  while (changed) {
    changed = false
    for (const e of graph.edges) {
      const dep = lookup.get(e.to)
      if (
        include.has(e.path) &&
        dep &&
        !include.has(dep) &&
        ['call', 'import', 'reference', 'extends'].includes(e.kind)
      ) {
        include.add(dep)
        changed = true
      }
    }
  }
  const map = lineMap(files)
  const spans = []
  for (const [name, src] of map) {
    if (include.has(name)) spans.push({ path: name, start: 1, end: src.starts.length })
    else
      for (const s of graph.symbols)
        if (s.path === name && !['module', 'variable'].includes(s.kind) && s.parent === name + '#<module>')
          spans.push({ path: name, start: s.start, end: s.start })
  }
  const ranges = mergeSpans(spans)
  const text = render(map, ranges)
  const tokens = count(text)
  if (tokens > cap) return null
  return { text, tokens, spans: ranges, strategy: 'graph', mode: 'focused', reason: 'named-body' }
}

export function createPolicy({ encoding = 'o200k_base', hardMaxTokens = 32768 } = {}) {
  valid(bounded(hardMaxTokens))
  const count = meter(encoding),
    prior = createOptimizer({ encoding, hardMaxTokens })
  const feedback = new Map(),
    pending = new Map()
  function select(files, graph, options = {}) {
    const { query, focusPath, hardMaxTokens: cap = hardMaxTokens, disable = [], editPath } = options
    valid(
      typeof query === 'string' &&
        query.trim() &&
        query.length <= 4096 &&
        bounded(cap, hardMaxTokens) &&
        Array.isArray(disable) &&
        disable.every((s) => flags.includes(s)),
    )
    valid(files.length > 0 && (!editPath || files.some((f) => f.path === editPath)))
    const on = (name) => !disable.includes(name)
    const intent = interpretQuery(query, graph, { focusPath: editPath ?? focusPath })
    const kind = editPath ? 'change' : intent.kind
    const language = lang(intent.focusPath ?? files[0].path)
    const key = kind + '/' + language
    const state = on('history') ? (feedback.get(key) ?? []) : []
    const failures = state.filter((x) => !x.success).length,
      requests = state.filter((x) => x.reread).length
    const initial =
      kind === 'completion' ? 740 : kind === 'dependency' ? 1250 : kind === 'change' ? 1700 : 550
    const maxTokens = options.maxTokens ?? initial
    valid(bounded(maxTokens))
    const full = fullContext(files)
    check(
      typeof encoding === 'function' ||
        !/(?:[\p{L}\p{M}\p{N}]{1025}|[^\p{L}\p{M}\p{N}\s]{1025}|\s{1025})/u.test(full),
      'LIMIT',
      'Split unusually long input runs',
    )
    const total = count(full)
    const group = { kind, files: files.length, fullTokens: total, language }
    const risk = (v) =>
      on('v3')
        ? predictContext({ ...group, strategy: v.strategy, tokens: v.tokens })
        : { error: 0.03, reread: 0.25, insufficient: 0.28, sufficiency: 0.72 }
    const original = prior.select(files, graph, { query, focusPath, maxTokens, hardMaxTokens: cap })
    const prediction = original.mode === 'escalate' ? { reread: 1, error: 1 } : risk(original)
    const pressure = Math.min(1, (2 * failures + requests) / (3 + state.length))
    const increase = on('adaptive')
      ? Math.min(1.75, pressure + Math.max(0, prediction.reread - 0.18) * 1.6)
      : 0
    const target = Math.min(cap, Math.round(maxTokens * (1 + increase)))
    const choices = []
    function offer(v, reason, refined = false) {
      if (!v || v.mode === 'escalate' || !v.text || v.tokens > cap || choices.some((c) => c.text === v.text))
        return
      if (
        kind === 'dependency' &&
        files.length > 1 &&
        v.mode !== 'full' &&
        new Set(v.spans.map((s) => s.path)).size < 2
      )
        return
      const p = risk(v)
      const hard = v.mode === 'full'
      const riskRead = hard ? 0 : p.reread
      const cost =
        v.tokens +
        (riskRead + pressure * 0.65) * (hard ? 0 : total + v.tokens) +
        p.error * Math.min(6000, total * 1.3)
      const objective = on('adaptive') ? cost : Math.abs(target - v.tokens)
      choices.push({
        ...v,
        refined,
        reason,
        objective,
        rereadProbability: riskRead,
        errorProbability: p.error,
        sufficiency: p.sufficiency,
      })
    }
    const offerFull = () => {
      if (total <= cap)
        offer(
          {
            text: full,
            tokens: total,
            mode: 'full',
            strategy: 'full',
            spans: files.map((f) => ({
              path: f.path,
              start: 1,
              end: Math.max(
                1,
                f.text.split(/\r\n?|\n|\u2028|\u2029/).length - Number(/[\r\n\u2028\u2029]$/.test(f.text)),
              ),
            })),
          },
          'full',
        )
    }
    let retry = false
    if (editPath) {
      const v = editing(files, graph, editPath, query, cap, count)
      if (v && v.tokens < total * 0.96) offer(v, 'named-body')
      else offerFull()
    } else if (
      !/\b(entire|whole|all)\s+(files?|sources?|repository|codebase)\b/i.test(query) &&
      pressure < 0.75
    ) {
      offer(original, original.reason)
      if (on('refinement') && intent.focusId && !intent.ambiguous && intent.refined !== query) {
        retry = true
        const focused = prior.select(files, graph, {
          query: intent.refined,
          focusPath: intent.focusPath,
          maxTokens: target,
          hardMaxTokens: cap,
        })
        offer(focused, 'refined', true)
        if (original.mode === 'escalate' && focused.mode === 'escalate') {
          const anchor = graph.symbols.find((s) => s.id === intent.focusId)
          if (anchor)
            offer(
              prior.select(files, graph, { query: anchor.name, focusPath: anchor.path, hardMaxTokens: cap }),
              'retry',
              true,
            )
        }
      }
      if (on('linked') && !intent.ambiguous && kind !== 'completion') {
        const linked = dependencyView(files, graph, { query, focusPath, maxTokens: target, encoding })
        if (linked)
          offer(
            { ...linked, strategy: kind === 'dependency' ? 'chain' : 'graph', mode: 'focused' },
            'call-chain',
            true,
          )
      }
      if (kind === 'completion' && on('neighborhood')) {
        const map = lineMap(files)
        const holes = []
        for (const f of files)
          for (const m of f.text.matchAll(/\b(?:MISSING_LINE|MISSING_CODE|FILL_HERE)\b/g))
            holes.push([f.path, f.text.slice(0, m.index).split(/\r\n?|\n/).length])
        if (holes.length === 1) {
          const [path, line] = holes[0]
          for (const size of [32, 20, 12]) {
            const spans = [
              {
                path,
                start: Math.max(1, line - size),
                end: Math.min(line + size, map.get(path).starts.length),
              },
            ]
            const text = render(map, spans),
              tokens = count(text)
            if (tokens <= target) {
              offer({ text, tokens, spans, strategy: 'line', mode: 'focused' }, 'marker')
              break
            }
          }
        }
      }
    }
    offerFull()
    const id = randomUUID()
    const sorted = choices.sort((a, b) => a.objective - b.objective)
    let pick = sorted[0]
    // A named declaration spanning multiple lines needs its body for "how" queries.
    if (
      on('linked') &&
      /\b(how|why|implementation|explain)\b/i.test(query) &&
      intent.focusId &&
      kind !== 'completion'
    ) {
      const linked = sorted.find((v) => v.reason === 'call-chain')
      if (linked && linked.tokens <= target) pick = linked
    }
    if (kind === 'completion' && on('neighborhood') && pick?.mode !== 'full') {
      const centered = sorted.find((v) => v.reason === 'marker' && v.tokens <= target)
      if (centered && pick && pick.tokens < Math.min(220, centered.tokens / 2)) pick = centered
    }
    if (!pick)
      return {
        id,
        status: 'escalate',
        mode: 'escalate',
        text: '',
        tokens: 0,
        fullTokens: total,
        kind,
        reason: 'hard-cap',
        retry,
        spans: [],
      }
    if (pending.size >= 4096) pending.delete(pending.keys().next().value)
    pending.set(id, key)
    return {
      ...pick,
      id,
      kind,
      status: 'compiled',
      fullTokens: total,
      target,
      alternatives: choices.map((x) => ({
        strategy: x.strategy,
        tokens: x.tokens,
        reason: x.reason,
        objective: x.objective,
      })),
      retry,
      fallback: pick.mode === 'full',
      recovered: original.mode === 'escalate' || (original.mode === 'full' && pick.mode !== 'full'),
      budgetChange: target - maxTokens,
      reviews: state.length,
      route: 'local',
    }
  }
  function review({ id, verified, success, reread = false }) {
    valid(verified === true && typeof success === 'boolean' && typeof reread === 'boolean')
    const key = pending.get(id)
    check(key, 'STALE', 'Unknown or consumed review')
    pending.delete(id)
    const history = feedback.get(key) ?? []
    history.push({ success, reread })
    if (history.length > 32) history.shift()
    feedback.set(key, history)
    return { status: 'reviewed', verified: true, correct: success, reviews: history.length }
  }
  return { select, review }
}

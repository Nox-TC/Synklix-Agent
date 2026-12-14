import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { check } from '../core.js'
import { meter } from '../v6/codec.js'
import { fullContext, selectContext } from '../select73/index.js'
import { features, predict } from './model.js'
import { index, retrieve } from './retrieve.js'

const weights = JSON.parse(readFileSync(new URL('../../models/optimizer74/weights.json', import.meta.url)))
const modes = ['line', 'graph', 'chain', 'full']
const switches = [...modes, 'v2', 'adaptive', 'feedback', 'ranker', 'routing']
const valid = (n) => check(n, 'REQUEST', 'Invalid context policy')
const cap = (n) => Number.isSafeInteger(n) && n > 0 && n <= 131072

function family(query, n) {
  if (
    n > 1 &&
    /\b(?:across|caller|callee|callers|imported|dependency|trace|follow|invokes?|calls?|chain|helper|modules?)\b/i.test(
      query,
    )
  )
    return 'dependency'
  if (/\b(?:missing|restore|placeholder|masked|completion|fill|infill)\b/i.test(query)) return 'completion'
  return 'lookup'
}

export function createOptimizer({
  encoding = 'o200k_base',
  hardMaxTokens = 32768,
  costs = {},
  local,
  flash,
  strong,
} = {}) {
  valid(cap(hardMaxTokens))
  const count = meter(encoding)
  const price = { input: 1, error: 12000, reread: 500, latency: 0.1, ...costs }
  valid(Object.values(price).every((n) => Number.isFinite(n) && n >= 0 && n <= 1e9))
  const providers = { local, flash, strong }
  valid(Object.values(providers).every((cb) => cb === undefined || typeof cb === 'function'))
  const pending = new Map(),
    history = new Map(),
    routes = new WeakMap()
  function select(files, graph, options = {}) {
    const { query = '', focusPath, maxTokens, strategy = 'auto', disable = [] } = options
    const hard = options.hardMaxTokens ?? hardMaxTokens
    valid(
      typeof query === 'string' &&
        query.isWellFormed() &&
        query.length <= 4096 &&
        (modes.includes(strategy) || strategy === 'auto') &&
        Array.isArray(disable) &&
        disable.length <= switches.length &&
        [...disable].every((k) => switches.includes(k)),
    )
    check(
      cap(hard) && hard <= hardMaxTokens && (maxTokens === undefined || cap(maxTokens)),
      'BUDGET',
      'Invalid token limit',
    )
    const full = fullContext(files)
    check(
      typeof encoding === 'function' ||
        !/(?:[\p{L}\p{M}\p{N}]{1025}|[^\p{L}\p{M}\p{N}\s]{1025}|\s{1025})/u.test(full),
      'LIMIT',
      'Split unusually long input runs',
    )
    const fullTokens = count(full),
      data = index(files, graph)
    valid(focusPath === undefined || data.sources.has(focusPath))
    const kind = family(query, files.length)
    const target = Math.min(maxTokens ?? { completion: 900, dependency: 1400, lookup: 600 }[kind], hard)
    const enabled = (k) =>
      !disable.includes(k) && (!modes.includes(k) || strategy === 'auto' || strategy === k)
    const candidates = []
    function offer(method, view, reason, confidence = 0) {
      const tokens = method === 'full' ? fullTokens : count(view.text)
      if (
        tokens > hard ||
        !view.text ||
        candidates.some((v) => v.strategy === method && v.text === view.text)
      )
        return
      const x = features({ strategy: method, tokens, fullTokens, kind, files: files.length })
      const key = kind + '/' + method
      const outcomes = enabled('feedback') ? (history.get(key) ?? []) : []
      function estimate(k) {
        const prior = enabled('v2')
          ? predict(weights[k], x)
          : method === 'full'
            ? 0.02
            : k === 'error'
              ? 0.05
              : 0.42
        // Structural evidence discounts the historical read risk. It cannot
        // certify an answer. Full source has no further context to reveal.
        const base =
          method === 'full' && k === 'reread' ? 0 : prior * (1 - confidence * (k === 'error' ? 0.25 : 0.8))
        return (base * 6 + outcomes.reduce((s, r) => s + r[k], 0)) / (6 + outcomes.length)
      }
      const rereadProbability = estimate('reread'),
        errorProbability = estimate('error')
      const sufficiency = 1 - Math.max(errorProbability, rereadProbability, estimate('insufficient'))
      const expectedLatencyMs = 700 + tokens * 0.08 + rereadProbability * (850 + fullTokens * 0.08)
      const expectedCost =
        price.input * (tokens + rereadProbability * (fullTokens + tokens)) +
        price.reread * rereadProbability +
        price.error * errorProbability +
        price.latency * expectedLatencyMs
      const penalty =
        method === 'full' || maxTokens === undefined ? 0 : Math.max(0, tokens - target) * price.input
      const uncertainty = kind === 'dependency' && method !== 'full' ? 0.15 * fullTokens * price.input : 0
      const objective = enabled('adaptive') ? expectedCost + penalty + uncertainty : Math.abs(target - tokens)
      candidates.push({
        ...view,
        tokens,
        reason,
        strategy: method,
        mode: method === 'full' ? 'full' : 'focused',
        rereadProbability,
        errorProbability,
        sufficiency,
        expectedCost,
        expectedLatencyMs,
        objective,
      })
    }
    if (enabled('full')) {
      const spans = [...data.sources.values()].map((f) => ({ path: f.path, start: 1, end: f.lines.length }))
      offer('full', { text: full, spans }, 'baseline')
    }
    const broad = /\b(?:entire|whole|all)\s+(?:files?|sources?|modules?|codebase|repository)\b/i.test(query)
    if (!broad && query.trim() && (strategy !== 'auto' || fullTokens > 256 || !candidates.length)) {
      let reason
      if (enabled('line') || enabled('chain'))
        reason = retrieve(data, graph, { query, kind, focusPath, enabled, offer })
      if (enabled('graph')) {
        const result = selectContext(files, graph, {
          query,
          focusPath,
          encoding,
          hardMaxTokens: hard,
          maxTokens: target,
          model: enabled('ranker'),
          strategy: kind === 'completion' ? 'completion' : 'lookup',
        })
        reason ??= result.reason
        if (result.mode === 'focused') {
          const confidence =
            kind === 'dependency'
              ? 0.1
              : ['line', 'marker', 'declaration'].includes(result.reason)
                ? 0.55
                : 0.25
          offer('graph', { text: result.text, spans: result.spans }, result.reason, confidence)
        }
      }
      // A one-file excerpt cannot establish the chain for an explicitly
      // cross-file query when a conservative complete view is available.
      if (kind === 'dependency' && strategy === 'auto' && candidates.some((c) => c.mode === 'full')) {
        for (let i = candidates.length - 1; i >= 0; i--) {
          const c = candidates[i]
          if (c.mode !== 'full' && (reason === 'ambiguous' || new Set(c.spans.map((s) => s.path)).size < 2))
            candidates.splice(i, 1)
        }
      }
    }
    const id = randomUUID()
    const base = { id, kind, fullTokens, target, alternatives: candidates.map(({ text, spans, ...r }) => r) }
    if (!candidates.length)
      return {
        ...base,
        mode: 'escalate',
        strategy: 'none',
        route: 'escalate',
        reason: fullTokens > hard ? 'hard-cap' : 'no-evidence',
        tokens: 0,
        text: '',
        spans: [],
        sufficiency: 0,
        rereadProbability: 1,
        errorProbability: 1,
      }
    candidates.sort((a, b) => a.objective - b.objective || a.tokens - b.tokens)
    const winner = candidates[0]
    const route = !enabled('routing')
      ? 'flash'
      : local && winner.sufficiency >= 0.88
        ? 'local'
        : winner.sufficiency < 0.45
          ? strong
            ? 'strong'
            : 'escalate'
          : 'flash'
    const result = { ...base, ...winner, route }
    if (enabled('feedback')) {
      if (pending.size >= 4096) pending.delete(pending.keys().next().value)
      pending.set(id, kind + '/' + winner.strategy)
    }
    routes.set(result, { route, query, text: result.text })
    return result
  }
  function feedback({ id, verified, success, reread = false } = {}) {
    valid(verified === true && typeof success === 'boolean' && typeof reread === 'boolean')
    const key = pending.get(id)
    check(key, 'STALE', 'Unknown or consumed selection')
    pending.delete(id)
    const rows = history.get(key) ?? []
    rows.push({ error: Number(!success), reread: Number(reread), insufficient: Number(!success || reread) })
    if (rows.length > 64) rows.shift()
    history.set(key, rows)
    return { bucket: key, reviews: rows.length }
  }
  async function route(view) {
    const job = routes.get(view)
    check(job, 'STALE', 'Unknown or consumed selection')
    routes.delete(view)
    const provider = providers[job.route]
    if (!provider) return { status: 'escalate', route: job.route, verified: false }
    return { status: 'completed', route: job.route, verified: false, result: await provider({ ...job }) }
  }
  return { select, feedback, route }
}

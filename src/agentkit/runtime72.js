import { createSourceView } from './source.js'
import { check } from '../core.js'
import { createToolContext } from '../compress72/index.js'
import { createRepoMemory } from '../repo72/index.js'
import { createSkillDiscovery, discoverSkills } from '../discovery72/index.js'
import { trainAdaptiveRouter, createCascade } from '../routing72/index.js'
import { normalizeRows } from '../dashboard72/summary.js'
import { renderDashboard } from '../dashboard72/index.js'

// Trusted host configuration is deliberately separate from individual jobs.
// Do not let a caller provide roots, endpoints, model prices or executable tools.
export function createLocalTools({ repository, encoding } = {}) {
  const context = createToolContext({ encoding })
  const code = createSourceView({ encoding, context })
  let memory
  function compact(text, options) {
    const settings =
      options?.kind === 'code' && options.intent === 'completion' && options.maxTokens === undefined
        ? { ...options, maxTokens: 4096 }
        : options
    const r = settings?.kind === 'code' ? code.compact(text, settings) : context.compact(text, settings)
    // The text already contains its expansion handle. Avoid sending a second
    // copy of the excerpts in an MCP response.
    return { text: r.text, id: r.id, tokens: r.tokens, originalTokens: r.originalTokens, exact: r.exact }
  }
  function repo(q) {
    check(repository, 'POLICY', 'Configure a repository at startup')
    memory ??= createRepoMemory(repository)
    const { query, path, action = 'context', maxTokens = 512 } = q
    let text,
      kind = 'file',
      truncated = false
    if (action === 'refresh') return memory.refresh({ force: true })
    if (action === 'stats') return memory.stats()
    if (action === 'read') {
      const page = memory.read(path, { start: q.start, lines: q.lines })
      text = page.text
      truncated = page.truncated
      kind = 'code'
    } else if (action === 'context') {
      const result = memory.context(query, { maxChars: 32768 })
      text = result.text
      truncated = true
    } else {
      check(['search', 'symbols'].includes(action), 'REPO', 'Unknown repository operation')
      const hits = memory[action](query, { limit: q.limit })
      text = hits.map((h) => h.path + ':' + h.line + ': ' + h.text).join('\n')
      kind = 'search'
      truncated = true
    }
    return {
      ...compact(text, { query, maxTokens, kind }),
      partialSource: truncated,
      reads: memory.stats().sourceReads,
    }
  }
  return {
    compact,
    repo,
    expand: context.expand,
    clear: context.clear,
    async wrap(tool, args, options) {
      check(typeof tool === 'function', 'REQUEST', 'Host tool required')
      const result = await tool(args)
      return compact(typeof result === 'string' ? result : JSON.stringify(result), options)
    },
  }
}

export function runtime72(engine, { repository, encoding, discover = false, providers, onMetric } = {}) {
  const tools = createLocalTools({ repository, encoding })
  const collector = discover ? createSkillDiscovery({ autonomy: engine }) : null
  let router,
    cascade,
    spent = 0
  const history = new Map(),
    reserved = new Set()
  const usedIds = new Set()
  const keyFor = (row) => JSON.stringify([row.mode, row.agent, row.suite, row.task, row.arm])
  function record(row) {
    const [clean] = normalizeRows([row])
    const key = keyFor(row)
    check(
      !history.has(key) && !reserved.has(key) && history.size + reserved.size < 10000,
      'CONFLICT',
      'Duplicate receipt or full window',
    )
    history.set(key, clean)
    onMetric?.({ ...clean })
    return clean
  }
  function fit(q) {
    const next = trainAdaptiveRouter(q.history, {
      precision: q.precision,
      minSupport: q.minSupport,
      byLabel: q.byLabel,
    })
    const current = cascade?.stats()
    check(!current?.stopped && !current?.reserved, 'BUDGET', 'Resolve outstanding costs before refitting')
    const used = spent + (current?.billed ?? 0)
    const candidate = providers
      ? createCascade({ ...providers, router: next, budget: providers.budget - used })
      : null
    spent = used
    router = next
    cascade = candidate
    return router.stats()
  }
  async function observe(q, result) {
    if (!collector || q.op !== 'trace' || result?.status !== 'recorded' || result.verified === false)
      return null
    const row = Object.fromEntries(
      ['params', 'steps', 'args', 'out', 'observed', 'expect']
        .filter((k) => q[k] !== undefined)
        .map((k) => [k, q[k]]),
    )
    if (!row.steps) return null
    const { status, skills, stats } = await collector.observe(row)
    return {
      status,
      stats,
      skills: skills.map(({ goal, id, support, learned }) => ({ goal, id, support, learned })),
    }
  }
  async function job(q) {
    switch (q.op) {
      case 'tool':
        return tools.compact(q.text, q)
      case 'expand-tool':
        return { text: tools.expand(q.id, q) }
      case 'repo':
        return tools.repo(q)
      case 'discover-skills':
        return discoverSkills(q.records, { autonomy: engine })
      case 'trace-step':
        check(collector, 'POLICY', 'Enable rolling discovery')
        return collector.observe(q.record)
      case 'fit-adaptive':
        return fit(q)
      case 'review-route':
        check(router, 'MISSING', 'Fit an adaptive router first')
        return router.feedback({ id: q.id, text: q.text, label: q.label })
      case 'route-adaptive': {
        check(router, 'MISSING', 'Fit an adaptive router first')
        const prediction = router.decide(q.text)
        return prediction.route === 'local'
          ? { status: 'completed', ...prediction, verified: false }
          : { status: 'escalate', route: 'cheap', code: 'LOW_CONFIDENCE' }
      }
      case 'cascade': {
        check(cascade, 'POLICY', 'Host providers and a fitted router are required')
        check(
          typeof q.id === 'string' &&
            q.id.trim() &&
            q.id.length <= 256 &&
            !usedIds.has(q.id) &&
            usedIds.size < 10000,
          'CONFLICT',
          'A unique task ID is required',
        )
        let key
        if (q.metric) {
          check(typeof q.metric.expected === 'string', 'REQUEST', 'Supply an independent expected class')
          const [row] = normalizeRows([
            {
              ...q.metric,
              correct: false,
              input: null,
              output: null,
              tools: null,
              calls: null,
              ms: null,
              cached: null,
              usd: null,
            },
          ])
          key = keyFor(row)
          check(
            !history.has(key) && !reserved.has(key) && history.size + reserved.size < 10000,
            'CONFLICT',
            'Duplicate or full window',
          )
          reserved.add(key)
        }
        const started = performance.now()
        const active = cascade
        let result
        usedIds.add(q.id)
        try {
          result = await active.classify({ id: q.id, text: q.text })
        } finally {
          if (key) reserved.delete(key)
        }
        if (q.metric) {
          const { suite, agent, task, arm, mode } = q.metric
          const sum = (k) =>
            result.receipts.some((r) => r[k] === undefined || r[k] === null)
              ? null
              : result.receipts.reduce((s, r) => s + r[k], 0)
          record({
            suite,
            agent,
            task,
            arm,
            mode,
            correct: result.status === 'completed' && q.metric.expected === result.label,
            calls: result.receipts.length,
            input: sum('input'),
            output: sum('output'),
            cached: sum('cached'),
            usd: sum('nanoUSD') === null ? null : sum('nanoUSD') / 1e9,
            ms: performance.now() - started,
            tools: 0,
          })
        }
        return result
      }
      case 'metric':
        return record(q.record)
      case 'metrics':
        return [...history.values()].map((row) => ({ ...row }))
      default:
        check(false, 'REQUEST', 'Unsupported agent job')
    }
  }
  return {
    job,
    observe,
    tools,
    report: (options) => renderDashboard([...history.values()], options),
    stats: () => ({
      metrics: history.size,
      routing: router?.stats(),
      provider: cascade ? { ...cascade.stats(), priorBilled: spent } : undefined,
    }),
    async close() {
      tools.clear()
      history.clear()
      await collector?.clear()
    },
  }
}

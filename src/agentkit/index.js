import { createCodingTeam } from '../session76/index.js'
export * from '../session76/index.js'
import { createDevSession } from '../session75/index.js'
export * from '../session75/index.js'
export * from '../flight75/index.js'
export * from '../monitor75/index.js'
import { budgetService } from './budget74.js'
export * from '../compiler74/index.js'
export { createResultVault, runGateway } from '../gateway74/index.js'
export * from '../compiler73/index.js'
import { contextService } from './context73.js'
export { createSourceView } from './source.js'
import { runtime72 } from './runtime72.js'
export { createLocalTools } from './runtime72.js'
export { trainAdaptiveRouter, createCascade } from '../routing72/index.js'
export { createToolContext } from '../compress72/index.js'
export { createRepoMemory } from '../repo72/index.js'
export { createSkillDiscovery, discoverSkills } from '../discovery72/index.js'
export { renderDashboard } from '../dashboard72/index.js'
import { check } from '../core.js'
import { createAutonomy } from '../autonomy/index.js'
import { createUsageMeter, packContext, unpackContext } from './usage.js'
import { trainRouter } from './classifier.js'
export { trainRouter, createAutonomy, createUsageMeter, packContext, unpackContext }
export { learnComposition } from '../composition/index.js'
export { chooseLessons } from '../composition/lessons.js'
export { composeGoal, learnWorkflow } from '../composition/skills.js'

// Only the host chooses a provider. Neither the text nor a worker job supplies
// a URL, credentials, tool callbacks or a billing policy.
export function createAgent({
  directory,
  project,
  share,
  provider,
  accept,
  rates,
  repository,
  rememberContext = false,
  encoding,
  discover,
  providers,
  onMetric,
  recorder,
  persistGraph = false,
} = {}) {
  const engine = createAutonomy({ directory, project, share })
  const next = runtime72(engine, {
    repository,
    encoding,
    discover,
    providers,
    onMetric,
  })
  const context = contextService({ repository, project, rememberContext, encoding })
  const budget = budgetService({ repository, project, rememberContext, encoding })
  let team, client
  let development
  let closed = false
  const open = () => check(!closed, 'CLOSED', 'Agent closed')
  const usage = createUsageMeter()
  const attempted = new Set()
  let router,
    adaptive = false
  const run = (q) => (recorder ? recorder.track(q, dispatch) : dispatch(q))
  async function dispatch(q) {
    open()
    check(q && typeof q.op === 'string', 'REQUEST', 'Expected a job')
    switch (q.op) {
      case 'select-source':
      case 'read-source':
      case 'ack-source':
      case 'source-stats':
        check(repository, 'POLICY', 'Configure a repository at startup')
        team ??= createCodingTeam({ repository, project, persistGraph, encoding })
        client ??= team.connect()
        return client.run(q)
      case 'focus':
      case 'inspect-focus':
      case 'follow':
      case 'review-focus': {
        check(repository, 'POLICY', 'Configure a repository at startup')
        development ??= createDevSession({ repository, project, encoding, persistGraph })
        if (q.op === 'focus') return development.focus(q)
        if (q.op === 'inspect-focus') return development.explain(q.id)
        if (q.op === 'follow') return development.follow(q)
        check(rememberContext, 'POLICY', 'Learning is disabled')
        return development.review(q)
      }
      case 'optimize':
      case 'more':
      case 'parallel':
      case 'chain':
      case 'rank':
      case 'prefetch':
      case 'review-context':
      case 'cache-plan':
        return budget.run(q)
      case 'compile-context':
      case 'expand-context':
      case 'context-graph':
      case 'context-predict':
      case 'context-used':
      case 'context-delta':
      case 'context-apply':
        return context.run(q)
      case 'remember':
        return engine.observe(q)
      case 'history':
        return engine.learn(q.history)
      case 'verify':
        return engine.verify(q)
      case 'correct':
        return engine.feedback(q)
      case 'predict':
        return engine.predict(q)
      case 'skills':
        return engine.list()
      case 'solve': {
        const r = await engine.solve(q)
        if (q.artifact !== true) delete r.program
        return r
      }
      case 'context':
        return packContext(q.text, q)
      case 'restore':
        return { text: unpackContext(q.text, q.previous) }
      case 'receipt':
        return usage.record(q)
      case 'stats':
        return {
          ...next.stats(),
          compiler: context.stats(),
          budget: budget.stats(),
          engine: engine.stats(),
          usage: usage.report(),
          router: router?.stats(),
        }
      case 'fit-adaptive': {
        const stats = await next.job(q)
        adaptive = true
        return stats
      }
      case 'fit': {
        router = trainRouter(q.history, { precision: q.precision, minSupport: q.minSupport })
        adaptive = false
        return router.stats()
      }
      case 'classify': {
        check(adaptive || router, 'MISSING', 'Fit a local router first')
        const decision = adaptive
          ? await next.job({ op: 'route-adaptive', text: q.text })
          : router.decide(q.text)
        if (decision.route === 'local') return { status: 'completed', ...decision, verified: false }
        if (!provider) return { status: 'escalate', route: 'model', code: 'LOW_CONFIDENCE' }
        const reply = await provider(q.text)
        return {
          status: 'completed',
          route: 'model',
          label: reply.label,
          verified: false,
          usage: reply.usage,
        }
      }
      default:
        return next.job(q)
    }
  }
  async function classify({ id, text }) {
    check(
      typeof accept === 'function' && rates && typeof id === 'string' && id.length > 0 && id.length <= 256,
      'REQUEST',
      'Host validation and pricing required',
    )
    check(!attempted.has(id), 'CONFLICT', 'A classification with this ID was already requested')
    check(attempted.size < 100000, 'LIMIT', 'Rotate this usage window')
    attempted.add(id)
    const result = await run({ op: 'classify', text })
    if (result.status !== 'completed') return result
    const success = await accept(id, result.label)
    const bill = usage.record({
      id,
      success,
      calls: result.route === 'model' ? [{ usage: result.usage, rates }] : [],
    })
    return { ...result, verified: success, bill }
  }
  async function observeJob(q, result) {
    open()
    const learned = await engine.observeJob(q, result)
    try {
      const discovery = await next.observe(q, result)
      return discovery ? { ...learned, discovery } : learned
    } catch (error) {
      return { ...learned, discovery: { status: 'skipped', code: error.code ?? 'DISCOVERY' } }
    }
  }
  return {
    run,
    classify,
    observeJob,
    tools: next.tools,
    report: next.report,
    async close() {
      closed = true
      team?.close()
      development?.close()
      budget.close()
      context.close()
      await next.close()
      await engine.close()
    },
  }
}
export { createBackgroundAgent } from './background.js'
export { agentConfig } from './clients.js'
export { priceUsage } from './usage.js'
export { routeBatches, classifyBatch } from './batch.js'
export { createFlashProvider } from './flash.js'
export { renderCostDashboard } from '../dashboard74/index.js'

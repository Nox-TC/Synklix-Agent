import { check } from '../core.js'
import { createBudgetCompiler, planTransfer } from '../compiler74/index.js'

// Only the host can configure the server executable, provider or root.
// Never accept an LSP command or a spend decision in a tool message.
export function budgetService({ repository, project, rememberContext, encoding }) {
  let compiler
  const open = () => {
    check(repository, 'POLICY', 'Configure a repository at startup')
    return (compiler ??= createBudgetCompiler({ repository, project, remember: rememberContext, encoding }))
  }
  function run(q) {
    if (q.op === 'cache-plan')
      return planTransfer(q.previous, q.text, {
        encoding,
        cachedPrefix: q.cachedPrefix,
        rates: q.rates,
        minCache: q.minCache,
        maxTokens: q.maxTokens,
      })
    const c = open()
    switch (q.op) {
      case 'optimize': {
        const {
          id,
          status,
          mode,
          strategy,
          text,
          transport,
          route,
          tokens,
          fullTokens,
          sufficiency,
          reason,
          complete,
        } = c.compile(q)
        return {
          id,
          status,
          mode,
          strategy,
          text,
          transport,
          route,
          tokens,
          fullTokens,
          sufficiency,
          reason,
          complete,
        }
      }
      case 'more':
        return c.more(q.id, q)
      case 'rank':
        return c.rank(q)
      case 'chain':
        return c.chains(q)
      case 'parallel':
        return c.search(q.query, q)
      case 'prefetch':
        return c.prefetch(q)
      case 'review-context': {
        check(rememberContext, 'POLICY', 'Only a trusted learning host can submit outcomes')
        const result = c.feedback(q)
        if (q.success) c.observe(q.id)
        return result
      }
      default:
        check(false, 'REQUEST', 'Unknown budget request')
    }
  }
  return { run, stats: () => compiler?.stats(), close: () => compiler?.close() }
}

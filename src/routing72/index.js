import { check } from '../core.js'
import { priceUsage } from '../agentkit/usage.js'
export { trainAdaptiveRouter } from './router.js'

const count = (n) => Number.isSafeInteger(n) && n >= 0
const valid = (value) => check(value, 'REQUEST', 'Expected host routing and billing settings')

function provider(config) {
  valid(typeof config?.call === 'function' && config.rates)
  const { call, maxInput, maxOutput } = config
  valid(count(maxInput) && count(maxOutput) && maxInput > 0 && maxOutput > 0)
  const { input, hit = input, output } = config.rates
  const rates = { input, hit, output }
  const cap = { prompt_tokens: maxInput, completion_tokens: maxOutput }
  const reserve = Math.max(
    priceUsage(cap, rates).nanoUSD,
    priceUsage({ ...cap, prompt_cache_hit_tokens: maxInput }, rates).nanoUSD,
  )
  valid(reserve > 0 && reserve <= Number.MAX_SAFE_INTEGER / 20000)
  return { call, rates, maxInput, maxOutput, reserve }
}

// Session-local ledger, in integer nanoUSD. The host enforces the declared
// token caps at the provider. Reserve before yielding, including concurrent jobs.
export function createCascade({ router, cheap, strong, budget } = {}) {
  valid(typeof router?.decide === 'function' && typeof router.stats === 'function' && count(budget))
  const classes = router.stats()?.classes
  valid(classes && typeof classes === 'object' && !Array.isArray(classes))
  const labels = new Set(Object.keys(classes))
  valid(labels.size >= 2 && labels.size <= 16)
  const stages = { cheap: provider(cheap), strong: provider(strong) }
  const attempted = new Set()
  let billed = 0,
    reserved = 0,
    calls = 0,
    unknown = 0,
    stopped = false

  async function classify(job) {
    valid(job && Object.keys(job).every((key) => key === 'id' || key === 'text'))
    const { id, text } = job
    valid(typeof id === 'string' && id.trim() && id.length <= 256)
    valid(typeof text === 'string' && text.trim() && text.isWellFormed() && text.length <= 4096)
    check(!attempted.has(id), 'CONFLICT', 'Task ID already requested')
    check(attempted.size < 10000, 'LIMIT', 'Rotate this billing window')
    const prediction = router.decide(text)
    valid(labels.has(prediction?.label) && ['local', 'cheap'].includes(prediction.route))
    attempted.add(id)
    const receipts = []
    function finish(route, label, code) {
      return {
        id,
        route,
        label,
        receipts,
        verified: false,
        status: code ? 'escalate' : 'completed',
        ...(code ? { code } : {}),
      }
    }
    if (prediction.route === 'local') return finish('local', prediction.label)
    for (const stage of ['cheap', 'strong']) {
      const { call, rates, reserve, maxInput, maxOutput } = stages[stage]
      if (stopped) return finish(stage, null, 'RECONCILE')
      if (reserve > budget - billed - reserved) return finish(stage, null, 'BUDGET')
      reserved += reserve
      calls++
      let result, bill
      try {
        result = await call(text)
        bill = priceUsage(result?.usage, rates)
      } catch {
        // A timeout or unusable counter set cannot establish a zero charge.
        unknown++
        stopped = true
        receipts.push({ stage, nanoUSD: null, reserved: reserve })
        return finish(stage, null, result === undefined ? 'PROVIDER' : 'USAGE')
      }
      reserved -= reserve
      billed += bill.nanoUSD
      receipts.push({ stage, ...bill })
      if (bill.input > maxInput || bill.output > maxOutput || bill.nanoUSD > reserve) {
        stopped = true
        return finish(stage, null, 'OVERRUN')
      }
      let label
      try {
        if (result.error) return finish(stage, null, 'PROVIDER')
        label = result.label
      } catch {
        return finish(stage, null, 'PROVIDER')
      }
      const answer = labels.has(label) ? label : null
      if (stage === 'strong') return answer === null ? finish(stage, null, 'LABEL') : finish(stage, answer)
      if (answer === prediction.label) return finish(stage, answer)
    }
  }
  return {
    classify,
    stats: () => ({ budget, billed, reserved, calls, unknown, stopped, tasks: attempted.size }),
  }
}

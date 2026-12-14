import test from 'node:test'
import assert from 'node:assert/strict'
import { trainAdaptiveRouter, createCascade } from '../src/routing72/index.js'

const history = Array.from({ length: 100 }, (_, i) => ({
  text: (i % 2 ? 'bug crash error ' : 'request feature add ') + i,
  label: i % 2 ? 'bug' : 'feature',
}))

test('independent held-out class gates respond to error and call cost', () => {
  const noisy = history.map((row, i) =>
    i % 11
      ? row
      : {
          text: row.text,
          label: row.label === 'bug' ? 'feature' : 'bug',
        },
  )
  function train(callCost) {
    return trainAdaptiveRouter(noisy, {
      precision: 0.7,
      minSupport: 35,
      byLabel: { bug: { errorCost: 100, callCost } },
    })
  }
  const low = train(0)
  const high = train(20)
  assert.equal(low.stats().classes.bug.threshold, null)
  assert.equal(high.stats().classes.bug.support, 50)
  assert.deepEqual(low.stats().classes.feature, high.stats().classes.feature)
  assert.equal(low.decide('bug crash error').route, 'cheap')
  assert.equal(high.decide('bug crash error').route, 'local')
  assert.throws(() => train(-1), { code: 'INPUT' })
})

test('verified feedback can veto one class without teaching a new unqualified threshold', () => {
  const router = trainAdaptiveRouter(history, {
    precision: 1,
    minSupport: 10,
    byLabel: { feature: { minSupport: 1000 } },
  })
  const text = 'bug crash error'
  assert.equal(router.decide(text).route, 'local')
  const review = { id: 'human', text, label: 'feature' }
  router.feedback(review)
  assert.equal(router.decide(text).route, 'cheap')
  assert.throws(() => router.feedback(review), { code: 'CONFLICT' })
  router.feedback({ id: 'checked', text: 'request feature add', label: 'feature' })
  assert.equal(router.stats().classes.feature.threshold, null)
  assert.throws(() => router.feedback({ ...review, label: 'unknown' }), { code: 'INPUT' })
})

const usage = { prompt_tokens: 4, prompt_cache_hit_tokens: 2, completion_tokens: 1, total_tokens: 5 }
const result = (label) => ({ label, usage })
const settings = { rates: { input: 1, hit: 0.5, output: 2 }, maxInput: 8, maxOutput: 1 }
function cascade(cheap, strong, budget = 20000) {
  return createCascade({
    router: {
      stats: () => ({ classes: { bug: {}, feature: {} } }),
      decide: (text) => ({ label: 'bug', route: text === 'known' ? 'local' : 'cheap' }),
    },
    cheap: { ...settings, call: cheap },
    strong: { ...settings, call: strong },
    budget,
  })
}

test('local, agreement and disagreement routes expose only title text to the provider', async () => {
  const seen = []
  const c = cascade(
    async (...args) => {
      seen.push(args)
      return result(args[0] === 'ambiguous' ? 'feature' : 'bug')
    },
    async (...args) => {
      seen.push(args)
      return result('feature')
    },
  )
  const local = await c.classify({ id: 'a', text: 'known' })
  assert.equal(local.route, 'local')
  assert.deepEqual(local.receipts, [])
  const cheap = await c.classify({ id: 'b', text: 'other' })
  assert.equal(cheap.route, 'cheap')
  assert.equal(cheap.receipts[0].nanoUSD, 5000)
  const strong = await c.classify({ id: 'c', text: 'ambiguous' })
  assert.equal(strong.route, 'strong')
  assert.equal(strong.label, 'feature')
  assert.equal(strong.verified, false)
  assert.deepEqual(
    strong.receipts.map((r) => r.stage),
    ['cheap', 'strong'],
  )
  assert.deepEqual(seen, [['other'], ['ambiguous'], ['ambiguous']])
  assert.equal(c.stats().billed, 15000)
  await assert.rejects(c.classify({ id: 'a', text: 'other' }), { code: 'CONFLICT' })
  await assert.rejects(c.classify({ id: 'd', text: 'other', provider: 'new' }), { code: 'REQUEST' })
})

test('unknown labels stay billed, invalid final response never returns a prediction', async () => {
  const c = cascade(
    () => result(null),
    () => result('alien'),
  )
  const r = await c.classify({ id: 'a', text: 'x' })
  assert.equal(r.code, 'LABEL')
  assert.equal(r.status, 'escalate')
  assert.equal(r.label, null)
  assert.equal(r.receipts.length, 2)
  assert.equal(c.stats().billed, 10000)
})

test('concurrent jobs and strong fallback cannot spend an outstanding reservation', async () => {
  let settle
  const c = cascade(
    () =>
      new Promise((resolve) => {
        settle = resolve
      }),
    () => result('bug'),
    10000,
  )
  const first = c.classify({ id: 'first', text: 'x' })
  assert.equal(c.stats().reserved, 10000)
  assert.equal((await c.classify({ id: 'second', text: 'y' })).code, 'BUDGET')
  settle(result('feature'))
  const r = await first
  assert.equal(r.code, 'BUDGET')
  assert.equal(r.label, null)
  assert.equal(r.receipts.length, 1)
  assert.equal(c.stats().calls, 1)
  assert.equal(c.stats().reserved, 0)
})

test('provider failures keep receipts and unknown charges stop further paid work', async () => {
  for (const [call, code] of [
    [
      async () => {
        throw Error('private')
      },
      'PROVIDER',
    ],
    [() => ({ label: 'bug', usage: { ...usage, total_tokens: 999 } }), 'USAGE'],
    [() => ({ label: 'bug', usage: { prompt_tokens: 10, completion_tokens: 2 } }), 'OVERRUN'],
  ]) {
    const c = cascade(call, () => result('bug'))
    const r = await c.classify({ id: 'request', text: 'x' })
    assert.equal(r.code, code)
    assert.equal(r.label, null)
    assert.equal(r.receipts[0].nanoUSD, code === 'OVERRUN' ? 14000 : null)
    assert.equal(c.stats().reserved, code === 'OVERRUN' ? 0 : 10000)
    assert.equal((await c.classify({ id: 'retry', text: 'x' })).code, 'RECONCILE')
    assert.equal(c.stats().calls, 1)
  }
  const c = cascade(
    () => ({ error: 'failed', usage }),
    () => result('bug'),
  )
  const r = await c.classify({ id: 'fail', text: 'x' })
  assert.equal(r.code, 'PROVIDER')
  assert.equal(r.receipts[0].nanoUSD, 5000)
})

test('a failed answer decoder still returns receipts for both charged stages', async () => {
  const c = cascade(
    () => result('feature'),
    () => ({
      usage,
      get label() {
        throw Error('private provider details')
      },
    }),
  )
  const r = await c.classify({ id: 'a', text: 'x' })
  assert.equal(r.code, 'PROVIDER')
  assert.equal(r.label, null)
  assert.deepEqual(r.receipts.map((bill) => bill.nanoUSD), [5000, 5000])
  assert.equal(c.stats().billed, 10000)
})

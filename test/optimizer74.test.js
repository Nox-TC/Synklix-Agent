import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createOptimizer } from '../src/optimizer74/index.js'
import { buildCodeGraph } from '../src/graph73/index.js'
import { fullContext } from '../src/select73/index.js'

const files = [
  { path: 'money.js', text: '// unrelated item\r\n'.repeat(160) + 'export function tax(n){return n*.3}\r\n' },
  { path: 'calc.js', text: 'import {tax} from "./money.js";\nexport function amount(n){ return n-tax(n) }' },
]
const graph = buildCodeGraph(files)
const query = 'Find the tax declaration'
const create = (options = {}) => createOptimizer({ encoding: (s) => s.length, ...options })

test('optimizer compares priced views and preserves the exact original spans', () => {
  const view = create().select(files, graph, { query })
  assert.equal(view.tokens, view.text.length)
  assert.equal(view.fullTokens, fullContext(files).length)
  assert.equal(view.mode, 'focused')
  assert.ok(view.tokens < view.fullTokens)
  assert.ok(view.alternatives.some((v) => v.strategy === 'full'))
  assert.ok(view.alternatives.every((v) => v.objective >= view.objective))
  assert.ok(view.text.includes('export function tax(n){return n*.3}\r\n'))
  assert.ok(view.spans.some((s) => s.path === 'money.js' && s.start <= 161 && s.end >= 161))
  for (const p of [view.errorProbability, view.rereadProbability, view.sufficiency])
    assert.ok(p >= 0 && p <= 1)
  const safe = create({ costs: { reread: 10000000 } }).select(files, graph, { query })
  assert.equal(safe.mode, 'full')
  assert.equal(safe.text, fullContext(files))
})

test('chain traversal retains both endpoints and each retriever can be isolated', () => {
  const opt = create()
  const paired = 'Trace the call from amount to the helper'
  const chain = opt.select(files, graph, { query: paired, strategy: 'chain' })
  assert.equal(chain.strategy, 'chain')
  assert.match(chain.text, /function amount/)
  assert.match(chain.text, /function tax/)
  for (const strategy of ['line', 'graph', 'full']) {
    const result = opt.select(files, graph, { query, strategy })
    assert.equal(result.strategy, strategy)
    assert.ok(result.alternatives.every((a) => a.strategy === strategy))
  }
  const staticView = opt.select(files, graph, { query, disable: ['chain', 'v2', 'adaptive', 'ranker'] })
  assert.ok(
    staticView.alternatives.every(
      (r) => r.strategy !== 'chain' && r.objective === Math.abs(staticView.target - r.tokens),
    ),
  )
  const only = opt.select(files, graph, { query, disable: ['chain', 'line', 'graph'] })
  assert.equal(only.strategy, 'full')
})

test('a hard cap cannot be raised by a job, broad or weak requests fail closed', () => {
  const opt = create({ hardMaxTokens: 200 })
  const focused = opt.select(files, graph, { query, maxTokens: 20 })
  assert.ok(focused.tokens > 0 && focused.tokens <= 200)
  for (const text of ['all files', 'unknownunmatched']) {
    const r = opt.select(files, graph, { query: text })
    assert.equal(r.mode, 'escalate')
    assert.deepEqual([r.text, r.tokens, r.spans], ['', 0, []])
  }
  assert.throws(() => opt.select(files, graph, { query, hardMaxTokens: 201 }), { code: 'BUDGET' })
  assert.throws(() => opt.select(files, graph, { query, disable: ['not-a-switch'] }), { code: 'REQUEST' })
  assert.throws(() => opt.select(files, graph, { query, focusPath: 'not-listed' }), { code: 'REQUEST' })
})

test('only verified, single-use reviews update their own strategy and task family', () => {
  const opt = create()
  const request = { query, strategy: 'line' }
  const before = opt.select(files, graph, request)
  const other = opt.select(files, graph, { query, strategy: 'graph' })
  const feedback = { id: before.id, verified: true, success: false, reread: true }
  assert.throws(() => opt.feedback({ ...feedback, verified: false }), { code: 'REQUEST' })
  assert.equal(opt.feedback(feedback).reviews, 1)
  assert.throws(() => opt.feedback(feedback), { code: 'STALE' })
  const after = opt.select(files, graph, request)
  assert.ok(
    after.errorProbability > before.errorProbability && after.rereadProbability > before.rereadProbability,
  )
  const off = opt.select(files, graph, { ...request, disable: ['feedback'] })
  assert.equal(off.sufficiency, before.sufficiency)
  assert.throws(() => opt.feedback({ ...feedback, id: off.id }), { code: 'STALE' })
  assert.equal(opt.select(files, graph, { query, strategy: 'graph' }).sufficiency, other.sufficiency)
})

test('routing is host opt-in, immutable after selection and single-use', async () => {
  const seen = []
  const callback = ({ route, text }) => seen.push({ route, text })
  const opt = create({ local: callback, flash: callback, strong: callback })
  const full = opt.select(files, graph, { query, strategy: 'full' })
  assert.equal(seen.length, 0)
  assert.equal(full.route, 'local')
  full.text = 'mutated'
  full.route = 'strong'
  assert.equal((await opt.route(full)).verified, false)
  assert.deepEqual(seen, [{ route: 'local', text: fullContext(files) }])
  await assert.rejects(opt.route(full), { code: 'STALE' })
  const disabled = opt.select(files, graph, { query, strategy: 'full', disable: ['routing'] })
  assert.equal((await opt.route(disabled)).route, 'flash')
  const no = create()
  assert.equal((await no.route(no.select(files, graph, { query }))).status, 'escalate')
})

test('V2 is bound to the fitted artifact and reports task-grouped validation', () => {
  const read = (name) => readFileSync(new URL('../' + name, import.meta.url))
  const report = JSON.parse(read('bench/optimizer74/results.json'))
  const weights = read('models/optimizer74/weights.json')
  assert.equal(createHash('sha256').update(weights).digest('hex'), report.sha256)
  assert.equal(report.trials, 880)
  assert.equal(new Set(report.validationTasks).size, 8)
  assert.equal(report.validationRows, 176)
})

test('repeated verified misses can move the same forced view to an opt-in stronger provider', async () => {
  const request = { query, strategy: 'line' }
  let calls = 0
  const opt = create({
    strong: () => {
      calls++
      return 'review'
    },
  })
  for (let i = 0; i < 10; i++) {
    const { id } = opt.select(files, graph, request)
    opt.feedback({ id, verified: true, success: false, reread: true })
  }
  const risky = opt.select(files, graph, request)
  assert.equal(risky.route, 'strong')
  assert.equal(calls, 0)
  assert.equal((await opt.route(risky)).result, 'review')
  assert.equal(calls, 1)
  const alternative = opt.select(files, graph, { query })
  assert.notEqual(alternative.strategy, 'line')
})

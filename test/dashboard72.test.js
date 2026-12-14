import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { renderDashboard } from '../src/dashboard72/index.js'
import { cohorts, normalizeRows } from '../src/dashboard72/summary.js'
import { presentation } from '../src/dashboard72/format.js'

function row(arm, options = {}) {
  return { arm, suite: 'code', agent: 'client', mode: 'live', task: 'A', correct: true,
    input: 20, cached: 10, output: 5, usd: 1, tools: 0, calls: 1, ms: 7.5, ...options }
}
const pair = [row('baseline'), row('synklix')]
const stats = records => cohorts(normalizeRows(records))[0]

test('matched costs charge failed attempts and cached input appears only once', () => {
  const result = stats([...pair, row('baseline', { task: 'B', usd: 3, correct: false }),
    row('synklix', { task: 'B' }), row('synklix', { task: 'C', usd: 100 })])
  assert.equal(result.baseline.unit, 4)
  assert.equal(result.synklix.unit, 1)
  assert.equal(result.change, -0.75)
  assert.equal(result.synklix.tokens, 50)
  assert.equal(result.unmatched, 1)
  assert.deepEqual(result.outcomes, [1, 1, 0, 0])
})

test('incomplete measurements, zero correct and zero baseline never imply free service', () => {
  for (const options of [{ correct: false }, { usd: null }]) {
    const result = stats([...pair, row('baseline', { task: 'B' }), row('synklix', { task: 'B', ...options })])
    if (options.usd === null) {
      assert.equal(result.synklix.usd, null)
      assert.equal(result.change, null)
    }
    const partial = stats([pair[0], row('synklix', options)])
    assert.equal(partial.synklix.unit, null)
    assert.equal(partial.change, null)
  }
  assert.equal(stats([row('baseline', { usd: 0 }), pair[1]]).change, null)
  const missing = stats([row('baseline', { input: null, cached: null, calls: null }), pair[1]])
  assert.equal(missing.baseline.tokens, null)
  assert.equal(missing.baseline.calls, null)
  assert.equal(missing.baseline.tools, 0)
})

test('lower cost at lower quality is marked as a tradeoff', () => {
  const result = stats([...pair, row('baseline', { task: 'B', usd: 10 }),
    row('synklix', { task: 'B', correct: false })])
  assert.equal(presentation(result, 'live').tone, 'warn')
  assert.match(presentation(result, 'live').caption, /lower accuracy/)
})

test('agent, suite, task and mode are separate pairing keys', () => {
  const results = cohorts([...pair, row('baseline',{ mode: 'replay' }),
    row('synklix',{ agent: 'other' }), row('baseline',{ suite: 'other' })])
  assert.deepEqual(results.map(g => g.baseline.n), [1,0,0,0])
  for (const g of results.slice(1)) assert.equal(g.change, null)
  assert.throws(() => renderDashboard([...pair, pair[0]]), /Duplicate task arm/)
})

test('invalid input fails before rendering', () => {
  for (const change of [{ input: -1 }, { cached: 21 }, { mode: 'test' }, { usd: Infinity },
    { tools: 2.5 }, { correct: 1 }, { agent: ' ' }, { calls: undefined }])
    assert.throws(() => renderDashboard([row('baseline', change)]), TypeError)
  assert.throws(() => renderDashboard([]), TypeError)
  assert.throws(() => renderDashboard(pair, { mode: 'replay' }), TypeError)
})

test('portable HTML escapes hostile labels, omits unrelated fields and pins its script', () => {
  const note = '</script><img src=x onerror=alert(1)>'
  const html = renderDashboard([row('baseline', { note, extra: 'private-test-field' }), pair[1]], { title: note })
  assert.doesNotMatch(html, /<img|private-test-field|<script src=/i)
  const payload = JSON.parse(html.match(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/)[1])
  assert.equal(payload.rows[0].note, note)
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  assert.ok(html.includes('sha256-' + createHash('sha256').update(script).digest('base64')))
})

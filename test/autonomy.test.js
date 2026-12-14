import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createAutonomy } from '../src/autonomy/index.js'
import { compileTrace } from '../src/trace/index.js'
import { runProgram } from '../src/program/core.js'

function setup(t, options) {
  const agent = createAutonomy(options)
  t.after(() => agent.close())
  return agent
}
const sample = (args, expect) => ({ args, expect })
const make = (goal, params, op, expect) => ({
  goal,
  program: compileTrace({ params, steps: [[goal, op, ...params]] }),
  checks: [sample([3, 5], expect)],
})
const mass = make('mass', ['qty', 'weight'], 'mul', 15)
const total = make('total', ['mass', 'price'], 'mul', 15)
const request = { goal: 'total', values: { qty: 2, weight: 4, price: 7 } }
const directory = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autonomy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('replays successful history, skips unconfirmed jobs and composes an unseen task', async (t) => {
  const a = setup(t)
  const { learned, results } = await a.learn([
    { request: mass, result: { status: 'rejected' } },
    { request: mass, result: { status: 'completed', verified: false } },
    { request: { program: mass.program }, result: { status: 'completed' } },
    { request: { ...mass, checks: [sample([4, 5], 50)] }, result: { status: 'verified' } },
    { request: { op: 'test', ...mass }, result: { status: 'completed' } },
    {
      request: { op: 'trace', args: [3, 5], expect: 15 },
      result: { status: 'recorded', program: total.program },
    },
  ])
  assert.equal(learned, 2)
  assert.deepEqual(
    results.map((r) => r.status),
    ['skipped', 'skipped', 'skipped', 'escalate', 'learned', 'learned'],
  )
  const r = await a.solve(request)
  assert.equal(r.value, 56)
  assert.equal(r.verified, false)
  assert.equal(r.used.length, 2)
  assert.equal(await runProgram(r.program, [2, 4, 7]), 56)
  assert.equal((await a.solve({ ...request, checks: [sample([4, 1, 5], 20)] })).verified, false)
  assert.equal((await a.solve({ ...request, expect: 56 })).verified, true)
  assert.equal((await a.solve({ ...request, expect: 56 })).route, 'cache')
  assert.equal((await a.solve({ ...request, expect: 55 })).code, 'COUNTEREXAMPLE')
  assert.equal((await a.solve({ ...request, checks: [sample([1, 2, 3], 8)] })).code, 'COUNTEREXAMPLE')
  assert.equal((await a.solve({ goal: 'unknown', values: { price: 4 } })).code, 'MISSING_INPUT')
})

test('in-memory proofs depend on all executable code, read parameters, signed zero and the contract', async (t) => {
  const a = setup(t)
  const program = compileTrace({ params: ['x', 'y', 'spare'], steps: [['m', 'mul', 'x', 'y']] })
  const checks = [sample([1, 2, 3], 2), sample([2, 3, 4], 6)]
  assert.equal((await a.verify({ program, checks })).executed, 2)
  const other = compileTrace({ params: ['a', 'b', 'c'], steps: [['r', 'mul', 'b', 'a']] })
  const next = await a.verify({ program: other, checks: [sample([1, 2, 7], 2), sample([4, 3, 4], 12)] })
  assert.equal(next.reused, 1)
  assert.equal(next.executed, 1)
  assert.equal((await a.verify({ program, checks: [sample([1, 2, 3], 3)] })).verified, false)
  const changed = structuredClone(program)
  changed.functions.main.nodes[0][1] = 'sub'
  assert.equal((await a.verify({ program: changed, checks })).verified, false)
  changed.functions.main.nodes = [
    ['m', 'mul', 'x', 'y'],
    ['dead', 'div', 'x', 'spare'],
  ]
  const failure = await a.verify({ program: changed, checks: [sample([1, 2, 0], 2)] })
  assert.equal(failure.failed.error, 'DOMAIN')
  const identity = { version: 3, entry: 'f', functions: { f: { params: ['x'], nodes: [], out: 'x' } } }
  const verify = (x, y) => a.verify({ program: identity, checks: [sample([x], y)] })
  assert.equal((await verify(-0, -0)).verified, true)
  assert.equal((await verify(0, -0)).verified, false)
  assert.equal((await verify({ $f64: '-0' }, -0)).verified, false)
  const effect = structuredClone(program)
  effect.functions.unused = { params: [], nodes: [['x', 'io', 'external']], out: 'x' }
  await assert.rejects(a.verify({ program: effect, checks }), { code: 'CAPABILITY' })
  await assert.rejects(a.observe({ ...mass, program: effect }), { code: 'CAPABILITY' })
})

test('incremental replay invalidates edited callees and reuses checks after unrelated edits', async (t) => {
  const a = setup(t)
  const program = compileTrace(
    { params: ['a', 'b'], steps: [['result', 'mass', 'a', 'b']] },
    { mass: mass.program },
  )
  program.functions.extra = { params: [], nodes: [['r', 'const', 0]], out: 'r' }
  const check = () => a.verify({ program, checks: mass.checks })
  assert.equal((await check()).executed, 1)
  program.functions.extra.nodes[0][2] = 3
  assert.equal((await check()).reused, 1)
  program.functions.t0f0.nodes[0][1] = 'sub'
  assert.equal((await check()).verified, false)
})

test('corrections commit atomically, change the composed dependency and block stale lessons', async (t) => {
  const a = setup(t)
  const wrong = make('mass', ['qty', 'weight'], 'add', 8)
  const { id } = await a.observe(wrong)
  await a.observe(total)
  assert.equal((await a.solve({ ...request, expect: 42 })).verified, true)
  const reject = { goal: 'mass', id, accepted: false }
  const invalid = await a.feedback({ ...reject, correction: { ...mass, checks: [sample([1, 1], 9)] } })
  assert.equal(invalid.code, 'COUNTEREXAMPLE')
  assert.equal((await a.solve(request)).value, 42)
  const fixed = await a.feedback({ ...reject, correction: mass })
  assert.equal(fixed.status, 'corrected')
  const r = await a.solve({ ...request, expect: 56 })
  assert.equal(r.value, 56)
  assert.equal(r.route, 'compose')
  await assert.rejects(a.observe(wrong), { code: 'BLOCKED' })
  await a.feedback({ ...reject, id: fixed.id })
  assert.equal((await a.solve(request)).code, 'MISSING_INPUT')
})

test('resolves feasible paths and abstains when equally supported skills conflict', async (t) => {
  const a = setup(t)
  await a.observe(make('mass', ['unavailable', 'qty'], 'sub', -2))
  const { id } = await a.observe(mass)
  const q = { goal: 'mass', values: { qty: 2, weight: 6 } }
  assert.equal((await a.solve(q)).value, 12)
  await a.observe(make('mass', ['qty', 'weight'], 'add', 8))
  assert.equal((await a.solve(q)).code, 'AMBIGUOUS')
  await a.feedback({ goal: q.goal, id, accepted: true })
  assert.equal((await a.solve(q)).value, 12)
})

test('persistent sharing needs both projects to opt in and never exports feedback or example values', async (t) => {
  const dir = directory(t)
  const first = setup(t, { directory: dir, project: 'one', share: true })
  const secret = 'unique-private-example'
  const { id } = await first.observe(mass)
  await first.observe({
    goal: 'count',
    params: ['s'],
    steps: [['n', 'length', 's']],
    checks: [sample([secret], secret.length)],
    share: false,
  })
  await first.close()
  assert.equal(readFileSync(join(dir, 'autonomy-v1.sqlite')).includes(secret), false)
  const reopened = setup(t, { directory: dir, project: 'one' })
  assert.equal(reopened.list().length, 2)
  const other = setup(t, { directory: dir, project: 'two' })
  assert.equal(other.list().length, 0)
  const shared = setup(t, { directory: dir, project: 'two', share: true })
  assert.deepEqual(
    shared.list().map((s) => s.id),
    [id],
  )
  await shared.observe(total)
  assert.equal((await shared.solve(request)).value, 56)
  await shared.feedback({ goal: 'mass', id, accepted: false })
  assert.equal((await shared.solve(request)).code, 'MISSING_INPUT')
  assert.equal(reopened.list().find((s) => s.id === id).vote, 0)
  const next = setup(t, { directory: dir, project: 'two', share: true })
  assert.equal((await next.solve(request)).code, 'MISSING_INPUT')
})

test('predicts a repeated transition only after two confirmations, snapshots inputs and drains on close', async (t) => {
  const a = setup(t)
  assert.equal(a.predict(), null)
  for (const s of [mass, total, mass]) await a.observe(s)
  assert.equal(a.predict(), null)
  await a.observe(total)
  await a.observe(mass)
  assert.deepEqual(a.predict(), { after: 'mass', goal: 'total', support: 2, confidence: 1 })
  const q = structuredClone(request)
  const result = a.solve(q)
  q.values.qty = 999
  await a.close()
  assert.equal((await result).value, 56)
  await assert.rejects(a.solve(request), { code: 'CLOSED' })
})

test('can infer a numeric correction from examples and requires an independent check', async (t) => {
  const a = setup(t)
  const { id } = await a.observe(make('mass', ['qty', 'weight'], 'add', 8))
  const correction = {
    params: ['qty', 'weight'],
    examples: [sample([2, 3], 6), sample([5, 9], 45)],
    checks: [sample([4, 3], 12)],
  }
  const feedback = { goal: 'mass', id, accepted: false, correction }
  const bad = await a.feedback({ ...feedback, correction: { ...correction, checks: [sample([4, 3], 7)] } })
  assert.equal(bad.code, 'COUNTEREXAMPLE')
  assert.equal(a.list().length, 1)
  assert.equal((await a.feedback(feedback)).status, 'corrected')
  assert.equal((await a.solve({ goal: 'mass', values: { qty: 11, weight: 5 } })).value, 55)
})

test('verified cache isolates callers, signed zeros and never grants verification without evidence', async (t) => {
  const a = setup(t)
  await a.observe({
    goal: 'items',
    params: ['x'],
    steps: [['result', 'array', 'x']],
    checks: [sample([5], [5])],
  })
  const q = { goal: 'items', values: { x: -0 }, expect: [-0] }
  const first = await a.solve(q)
  first.value[0] = 100
  first.program.functions.main.nodes.length = 0
  const hit = await a.solve({ goal: 'items', values: { x: -0 } })
  assert.equal(hit.route, 'cache')
  assert.equal(hit.verified, false)
  assert.deepEqual(hit.value, [-0])
  assert.deepEqual(await runProgram(hit.program, [-0]), [-0])
  const miss = await a.solve({ goal: 'items', values: { x: 0 } })
  assert.equal(miss.route, 'execute')
  assert.deepEqual(miss.value, [0])
})

test('observes changes from other connections before planning or serving a cached answer', async (t) => {
  const options = { directory: directory(t), share: true }
  const owner = setup(t, { ...options, project: 'owner' })
  const reader = setup(t, { ...options, project: 'reader' })
  assert.equal(reader.list().length, 0)
  const { id } = await owner.observe(mass)
  reader.list()[0].params[0] = 'unrelated'
  assert.equal(reader.list()[0].params[0], 'qty')
  const q = { goal: 'mass', values: { qty: 2, weight: 6 }, expect: 12 }
  assert.equal((await reader.solve(q)).verified, true)
  assert.equal((await reader.solve(q)).route, 'cache')
  await owner.feedback({ goal: 'mass', id, accepted: false })
  assert.equal((await reader.solve(q)).code, 'MISSING_INPUT')
})

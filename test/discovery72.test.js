import test from 'node:test'
import assert from 'node:assert/strict'
import { createSkillDiscovery, discoverSkills } from '../src/discovery72/index.js'
import { createAutonomy } from '../src/autonomy/index.js'
import { compileTrace } from '../src/trace/index.js'
import { runProgram } from '../src/program/core.js'

function order(n, tail) {
  const count = 'count' + n
  const gross = 'gross' + n
  const inputs = { order: { qty: n }, field: 'qty', price: 7, discount: 3, extra: n + 2 }
  const due = n * 7 - 3
  const calls = [
    { id: count, tool: 'get', refs: ['order', 'field'], result: n },
    { id: 'context', tool: 'abs', refs: ['extra'], result: n + 2 },
    { id: gross, tool: 'mul', refs: n % 2 ? [count, 'price'] : ['price', count], result: n * 7 },
    { id: 'due', tool: 'sub', refs: [gross, 'discount'], result: due },
    {
      id: 'final',
      tool: tail,
      refs: ['due', 'context'],
      result: { add: due + n + 2, mul: due * (n + 2), sub: due - n - 2 }[tail],
    },
  ]
  return { inputs, calls, expect: calls.at(-1).result }
}
const orders = () => [order(1, 'add'), order(2, 'mul'), order(3, 'sub')]
function setup(t) {
  const a = createAutonomy()
  t.after(() => a.close())
  return a
}

test('extracts a non-contiguous dependency slice, lifts fields and avoids storing examples', async (t) => {
  const autonomy = setup(t)
  const r = await discoverSkills(orders(), { autonomy })
  assert.equal(r.status, 'discovered')
  assert.equal(r.skills.length, 1)
  const [skill] = r.skills
  assert.deepEqual(skill.operations, ['get', 'mul', 'sub'])
  assert.deepEqual(skill.params, ['price', 'order', 'field', 'discount'])
  assert.equal(skill.goal, 'due')
  assert.equal(skill.support, 3)
  assert.equal(skill.verified, true)
  assert.equal(skill.learned, true)
  assert.ok(!JSON.stringify(r).includes('"qty"'))
  assert.ok(r.stats.subsumed >= 1)
  const result = await autonomy.solve({
    goal: 'due',
    values: { order: { units: 15 }, field: 'units', price: 4, discount: 2 },
  })
  assert.equal(result.value, 58)
  assert.equal(result.verified, false)
  assert.equal((await discoverSkills(orders(), { autonomy })).stats.existing, 1)
  assert.equal(autonomy.stats().learned, 1)
  await autonomy.feedback({ goal: 'due', id: skill.id, accepted: false })
  const blocked = await discoverSkills(orders(), { autonomy })
  assert.equal(blocked.stats.blocked, 1)
  assert.equal(blocked.skills.length, 0)
})

test('normalizes renamed registers, shared operands and reordered declarations', async () => {
  const records = [2, 3, 4].map((n) => ({
    params: ['x' + n, 'base'],
    args: [n, 1],
    steps: [
      ['a', 'sub', 'x' + n, 'base'],
      ['out' + n, 'mul', 'a', 'a'],
    ],
    expect: (n - 1) ** 2,
  }))
  records[1].params.reverse()
  records[1].args.reverse()
  const [s] = (await discoverSkills(records)).skills
  assert.deepEqual(s.params, ['input0', 'base'])
  assert.match(s.goal, /^skill_[0-9a-f]{16}$/)
  assert.equal(await runProgram(s.program, [11, 2]), 81)
  assert.equal((await discoverSkills(records.reverse())).skills[0].id, s.id)
})

test('uses verified upstream values as fields at a slice boundary', async () => {
  const rows = ['neg', 'abs', 'floor'].map((op, i) => {
    const x = i + 2,
      y = op === 'neg' ? -x : x
    return {
      params: ['x', 'fee', 'rate'],
      args: [x, 3, 5],
      steps: [
        ['amount', op, 'x'],
        ['net', 'sub', 'amount', 'fee'],
        ['bill', 'mul', 'net', 'rate'],
      ],
      expect: (y - 3) * 5,
    }
  })
  const { skills } = await discoverSkills(rows)
  assert.equal(skills.length, 1)
  assert.equal(skills[0].goal, 'bill')
  assert.deepEqual(skills[0].params, ['rate', 'amount', 'fee'])
  assert.equal(await runProgram(skills[0].program, [2, 100, 10]), 180)
})

test('only observed active outputs can support a skill and repeated projected inputs count once', async () => {
  const same = orders().map((_, i) => {
    const row = order(3, ['add', 'mul', 'sub'][i])
    row.inputs.order = i % 2 ? { qty: 3, ignored: true } : { ignored: true, qty: 3 }
    row.inputs.unused = i
    return row
  })
  assert.equal((await discoverSkills(same)).skills.length, 0)
  const missing = orders().map(({ inputs, calls, expect }) => ({
    params: Object.keys(inputs),
    args: Object.values(inputs),
    steps: calls.map((c) => [c.id, c.tool, ...c.refs]),
    expect,
  }))
  assert.equal((await discoverSkills(missing)).skills.length, 0)
  const dead = orders().map((r) => ({ ...r, out: 'context', expect: r.calls[1].result }))
  assert.equal((await discoverSkills(dead)).skills.length, 0)
  const constant = [1, 2, 3].map((x) => ({
    params: ['x'],
    args: [x],
    steps: [
      ['y', 'abs', 'x'],
      ['z', 'sub', 'y', 'y'],
    ],
    expect: 0,
  }))
  assert.equal((await discoverSkills(constant)).status, 'collecting')
})

test('discards failed sources, refuses corrupt observations before any write, enforces limits', async (t) => {
  const autonomy = setup(t)
  const corrupt = order(4, 'mul')
  corrupt.calls[1].result = 0
  await assert.rejects(discoverSkills([...orders(), corrupt], { autonomy }), { code: 'COUNTEREXAMPLE' })
  assert.equal(autonomy.list().length, 0)
  corrupt.status = 'failed'
  const r = await discoverSkills([...orders(), corrupt], { autonomy, threshold: 4 })
  assert.equal(r.stats.skipped, 1)
  assert.equal(r.skills.length, 0)
  await assert.rejects(discoverSkills(orders(), { threshold: 1 }), { code: 'DISCOVERY' })
  await assert.rejects(discoverSkills(orders(), { maxSteps: 17 }), { code: 'DISCOVERY' })
  await assert.rejects(discoverSkills([{ ...order(1, 'add'), tools: {} }]), { code: 'DISCOVERY' })
  await assert.rejects(discoverSkills([{ ...order(1, 'add'), expect: 0 }]), { code: 'COUNTEREXAMPLE' })
})

test('isolates host tool programs and rejects unregistered and effectful calls', async () => {
  const tools = { lookup: compileTrace({ params: ['o', 'k'], steps: [['v', 'get', 'o', 'k']] }) }
  const rows = orders()
  for (const row of rows) row.calls[0].tool = 'lookup'
  await assert.rejects(discoverSkills(rows), { code: 'TRACE' })
  const result = discoverSkills(rows, { tools })
  tools.lookup.functions.main.nodes[0] = ['v', 'io', 'fetch', 'o', 'k']
  const [skill] = (await result).skills
  assert.equal(await runProgram(skill.program, [4, { n: 6 }, 'n', 1]), 23)
  await assert.rejects(discoverSkills(rows, { tools }), { code: 'CAPABILITY' })
})

test('a different skill for an existing goal cannot silently displace it', async (t) => {
  const autonomy = setup(t)
  const { id } = await autonomy.observe({
    goal: 'due',
    params: ['a', 'b'],
    steps: [['sum', 'add', 'a', 'b']],
    checks: [{ args: [2, 3], expect: 5 }],
  })
  const r = await discoverSkills(orders(), { autonomy })
  assert.equal(r.stats.conflicts, 1)
  assert.deepEqual(
    autonomy.list().map((s) => s.id),
    [id],
  )
})

test('duplicating an entire job with three matching internal fragments adds no support', async () => {
  const row = { params: ['a', 'b', 'c'], args: [1, 2, 3], steps: [], observed: [] }
  for (const [i, name] of row.params.entries()) {
    row.steps.push(['n' + i, 'neg', name], ['m' + i, 'abs', 'n' + i])
    row.observed.push(-i - 1, i + 1)
  }
  row.steps.push(['result', 'array', 'm0', 'm1', 'm2'])
  row.observed.push(row.args)
  row.expect = row.args
  const r = await discoverSkills([row, row, row])
  assert.equal(r.skills.length, 0)
})

test('never promotes a graph mined from altered signed zero observations', async () => {
  const row = {
    params: ['x'],
    args: [0],
    steps: [
      ['negative', 'neg', 'x'],
      ['positive', 'abs', 'negative'],
    ],
    observed: [0, 0],
    expect: 0,
  }
  await assert.rejects(discoverSkills([row]), { code: 'COUNTEREXAMPLE' })
})

test('replicated observations through host tool aliases deduplicate by executable identity', async (t) => {
  const autonomy = setup(t)
  const tool = compileTrace({ params: ['o', 'k'], steps: [['v', 'get', 'o', 'k']] })
  const make = (alias) =>
    orders().map((row) => {
      row.calls[0].tool = alias
      return row
    })
  const r = await discoverSkills([...make('lookup'), ...make('locate')], {
    tools: { lookup: tool, locate: tool },
    autonomy,
  })
  assert.equal(r.skills.filter((s) => s.goal === 'due').length, 1)
  assert.equal(autonomy.stats().learned, 1)
})

test('automatic rolling discovery serializes snapshots and ignores failed or corrupt jobs', async (t) => {
  const autonomy = setup(t)
  const collector = createSkillDiscovery({ autonomy, capacity: 3 })
  const [a, b, c] = orders()
  const first = collector.observe(a)
  a.inputs.price = 9000
  assert.equal((await first).stats.retained, 1)
  await assert.rejects(collector.observe({ ...b, expect: 555 }), { code: 'COUNTEREXAMPLE' })
  assert.equal((await collector.observe({ ...b, status: 'failed' })).stats.retained, 1)
  const [second, third, fourth] = await Promise.all([b, c, order(4, 'mul')].map((r) => collector.observe(r)))
  assert.equal(second.status, 'collecting')
  assert.equal(third.stats.learned, 1)
  assert.equal(fourth.stats.retained, 3)
  assert.equal(fourth.stats.existing, 1)
  assert.equal(autonomy.stats().learned, 1)
  await collector.clear()
  assert.equal((await collector.observe(c)).stats.retained, 1)
  assert.equal(autonomy.list().length, 1)
})

test('a branching search exceeding its budget fails before any skill is registered', async (t) => {
  const autonomy = setup(t)
  const labels = Array.from({ length: 16 }, (_, i) => 'v' + i)
  const wide = {
    params: ['x'],
    args: [1],
    steps: [...labels.map((label) => [label, 'abs', 'x']), ['out', 'array', ...labels]],
    expect: labels.map(() => 1),
  }
  await assert.rejects(discoverSkills([...orders(), wide], { autonomy }), { code: 'LIMIT' })
  assert.equal(autonomy.list().length, 0)
})

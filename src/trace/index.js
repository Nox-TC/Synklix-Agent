import { check } from '../core.js'
import { lowerProgram, bounded, relinkFunction, runProgram } from '../program/core.js'
import { isDeepStrictEqual as equal } from 'node:util'
import { sha256 } from '../store/sync.js'
import { createNeuralRuntime } from '../neural-runtime/index.js'
import { inputKey, validateExamples, grade } from '../os/solve.js'

const id = (x) =>
  typeof x === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/.test(x) && !['constructor', 'prototype'].includes(x)
const opcodes = new Set([
  'add',
  'sub',
  'mul',
  'div',
  'abs',
  'max',
  'min',
  'sqrt',
  'neg',
  'ceil',
  'floor',
  'round',
  'trunc',
  'length',
  'get',
  'concat',
  'eq',
  'gt',
  'select',
  'array',
  'object',
  'startsWith',
  'endsWith',
  'includes',
])
const key = (x) => sha256(JSON.stringify(x, (_, v) => (Object.is(v, -0) ? JSON.rawJSON('-0') : v)))
// Permutations are safe only for symmetric numeric primitives.
function semantic(p) {
  const plan = lowerProgram(p)
  for (const [, body] of plan.code)
    for (const [op, , refs] of body) if (['add', 'mul', 'min', 'max'].includes(op)) refs.sort((a, b) => a - b)
  return key(plan)
}
const validate = (ok, why) => check(ok, 'TRACE', why)
const fields = (x, names) =>
  x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).every((k) => names.includes(k))

// Link only host-registered graph functions. No tool path, source code,
// ambient effects or materialized input data can become an instruction.
export function compileTrace({ params, steps, out }, tools = {}) {
  validate(
    Array.isArray(params) &&
      params.length > 0 &&
      params.length <= 32 &&
      new Set(params).size === params.length &&
      params.every(id),
    'Invalid trace parameters',
  )
  validate(Array.isArray(steps) && steps.length > 0 && steps.length <= 256, 'Use 1 to 256 steps')
  const nodes = [],
    functions = { main: { params: [...params], nodes, out: out ?? steps.at(-1)?.[0] } }
  const regs = new Set(params),
    links = new Map()
  for (const step of steps) {
    validate(Array.isArray(step) && step.length >= 2, 'Expected a result, operation and references')
    const [to, op, ...args] = step
    validate(
      id(to) && !regs.has(to) && args.every((x) => regs.has(x)),
      'Use new IDs and existing argument references only',
    )
    if (opcodes.has(op)) nodes.push([to, op, ...args])
    else {
      validate(id(op) && op !== 'io' && Object.hasOwn(tools, op), 'Tool is not registered')
      if (!links.has(op)) {
        const lib = structuredClone(tools[op])
        check(!lowerProgram(lib).effects, 'CAPABILITY', 'Trace tools must be pure')
        const names = new Map(Object.keys(lib.functions).map((name, i) => [name, 't' + links.size + 'f' + i]))
        links.set(op, names.get(lib.entry))
        for (const [name, fn] of Object.entries(lib.functions))
          functions[names.get(name)] = relinkFunction(fn, names)
      }
      nodes.push([to, 'call', links.get(op), ...args])
    }
    regs.add(to)
  }
  validate(
    nodes.some((x) => x[0] === functions.main.out),
    'Return a recorded step',
  )
  const p = { version: 3, functions, entry: 'main' }
  lowerProgram(p)
  return p
}
export function createTraceCompiler({ directory, tools = {}, threshold = 3, registry } = {}) {
  validate(Number.isInteger(threshold) && threshold >= 3 && threshold <= 32, 'Invalid discovery threshold')
  const library = registry ?? createNeuralRuntime({ directory })
  const catalogs = structuredClone(tools)
  const groups = new Map(),
    history = [],
    cache = new Map()
  const counts = { recorded: 0, compiled: 0, invocations: 0, reused: 0, expertHits: 0 }
  let closed = false
  const open = () => check(!closed, 'CLOSED', 'Compiler closed')
  function begin(params, values) {
    open()
    bounded(values)
    validate(
      Array.isArray(params) && Array.isArray(values) && params.length === values.length,
      'Expected one value for each input',
    )
    const args = structuredClone(values),
      names = structuredClone(params),
      steps = [],
      results = []
    let finished = false,
      running = false,
      poisoned = false
    async function step(to, op, ...refs) {
      open()
      validate(!finished && !poisoned && !running, 'Trace is closed or busy')
      running = true
      try {
        const proposal = [to, op, ...refs]
        const p = compileTrace({ params: names, steps: [...steps, proposal] }, catalogs)
        const result = await runProgram(p, args, { budget: 50000 })
        steps.push(proposal)
        results.push(key(result))
        return structuredClone(result)
      } catch (e) {
        poisoned = true
        throw e
      } finally {
        running = false
      }
    }
    async function finish(expect, { out } = {}) {
      open()
      validate(!finished && !running && !poisoned && steps.length, 'No successful trace')
      finished = true
      bounded(expect)
      expect = structuredClone(expect)
      const program = compileTrace({ params: names, steps, out }, catalogs)
      const selected = steps.findIndex((s) => s[0] === program.functions.main.out)
      const actual = await runProgram(program, args)
      check(
        equal(actual, expect) && key(actual) === results[selected],
        'COUNTEREXAMPLE',
        'Trace output failed its contract',
      )
      const shape = semantic(program),
        fingerprint = inputKey(args)
      if (!groups.has(shape)) {
        if (groups.size >= 64) groups.delete(groups.keys().next().value)
        groups.set(shape, { program, rows: new Map(), published: null })
      }
      const group = groups.get(shape)
      const current = group.rows.get(fingerprint)
      if (current) check(equal(current.expect, actual), 'CONFLICT', 'Inconsistent examples')
      if (!current && group.rows.size < 32) group.rows.set(fingerprint, { args, expect: actual })
      const event = {
        shape,
        steps: steps.length,
        distinct: group.rows.size,
        eligible: group.rows.size >= threshold,
      }
      history.push(event)
      if (history.length > 128) history.shift()
      counts.recorded++
      return { ...event, value: structuredClone(actual), program: structuredClone(program) }
    }
    return { step, finish }
  }
  async function record(request) {
    const q = structuredClone(request)
    validate(
      fields(q, ['params', 'args', 'steps', 'out', 'expect', 'observed']) && Object.hasOwn(q, 'expect'),
      'Expected a checked trace',
    )
    bounded(q)
    validate(Array.isArray(q.steps) && q.steps.length > 0 && q.steps.length <= 256, 'Invalid steps')
    if (q.observed !== undefined)
      validate(
        Array.isArray(q.observed) && q.observed.length === q.steps.length,
        'Expected an observation per step',
      )
    const cursor = begin(q.params, q.args)
    for (const [i, s] of q.steps.entries()) {
      validate(Array.isArray(s) && s.length <= 130, 'Malformed step')
      const r = await cursor.step(...s)
      if (q.observed !== undefined)
        check(equal(q.observed[i], r), 'COUNTEREXAMPLE', 'Intermediate observation mismatch', { index: i })
    }
    return cursor.finish(q.expect, { out: q.out })
  }
  async function promote(shape, name, checks = []) {
    open()
    const g = groups.get(shape)
    validate(g, 'Trace group is missing or expired')
    validate(Array.isArray(checks), 'Expected checks')
    const tests = [...g.rows.values(), ...structuredClone(checks)]
    validateExamples(tests, g.program.functions.main.params.length, threshold)
    const status = await grade(g.program, tests)
    check(!status.failed, 'COUNTEREXAMPLE', 'Trace failed held-out replay')
    const existing = library.list().find((m) => m.name === name)
    const stored = existing && library.resolve(name).program
    const program = stored && semantic(stored) === shape ? stored : g.program
    const entry = await library.publish({ name, program, checks: tests })
    g.published = entry
    counts.compiled++
    return { ...entry, shape, status: 'compiled' }
  }
  async function discover({ params, steps, out, observations, name }) {
    open()
    validate(
      Array.isArray(observations) && observations.length > 0 && observations.length <= 32,
      'Expected a bounded observation list',
    )
    // Validate all exemplars before publishing, even if a previous group exists.
    observations = structuredClone(observations)
    bounded(observations)
    params = structuredClone(params)
    steps = structuredClone(steps)
    const verified = []
    for (const row of observations) {
      validate(fields(row, ['args', 'expect', 'observed']), 'Expected an observation')
      const q = { params, steps, ...(out === undefined ? {} : { out }), args: row.args, expect: row.expect }
      if (row.observed !== undefined) q.observed = row.observed
      verified.push(await record(q))
    }
    const last = verified.at(-1)
    if (!last.eligible) return { status: 'collecting', shape: last.shape, distinct: last.distinct }
    const generated = name ?? 'expert_' + last.shape.slice(0, 16) + '@1.0.0'
    return promote(last.shape, generated)
  }
  async function invoke(name, rows, { id: pin, cache: useCache = true } = {}) {
    open()
    const entry = library.resolve(name)
    if (pin !== undefined) check(pin === entry.id, 'STALE', 'Changed skill')
    bounded(rows)
    const k = useCache ? key([semantic(entry.program), rows]) : null
    counts.invocations++
    if (useCache && cache.has(k)) {
      counts.reused++
      return { name, id: entry.id, values: structuredClone(cache.get(k)), route: 'cache', verified: true }
    }
    const r = await library.invoke(name, rows, { id: entry.id, verify: true })
    if (useCache && r.verified === true) {
      if (cache.size >= 64) cache.delete(cache.keys().next().value)
      cache.set(k, structuredClone(r.values))
    }
    return r
  }
  async function mine(records) {
    open()
    bounded(records)
    validate(
      Array.isArray(records) && records.length > 0 && records.length <= 64,
      'Expected one to 64 recorded actions',
    )
    const candidates = new Set()
    for (const recordInput of structuredClone(records)) {
      const event = await record(recordInput)
      if (event.eligible) candidates.add(event.shape)
    }
    const skills = []
    for (const shape of candidates) {
      skills.push(await promote(shape, 'expert_' + shape.slice(0, 16) + '@1.0.0'))
    }
    return { status: skills.length ? 'compiled' : 'collecting', skills }
  }
  async function route(template, rows, opts = {}) {
    open()
    const p = compileTrace(template, catalogs),
      shape = semantic(p)
    const entry =
      groups.get(shape)?.published ??
      library.list().find((m) => semantic(library.resolve(m.name).program) === shape)
    if (!entry) return { status: 'escalate', code: 'NO_MATCH' }
    counts.expertHits++
    return { status: 'completed', ...(await invoke(entry.name, rows, { id: opts.id ?? entry.id })) }
  }
  return {
    begin,
    record,
    mine,
    discover,
    promote,
    invoke,
    route,
    list: library.list,
    history: () => structuredClone(history),
    stats: () => ({ ...counts, groups: groups.size, cache: cache.size }),
    async close() {
      closed = true
      groups.clear()
      cache.clear()
      if (!registry) await library.close()
    },
  }
}

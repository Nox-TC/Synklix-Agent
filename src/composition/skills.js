import { check } from '../core.js'
import { compileTrace } from '../trace/index.js'
import { bounded, lowerProgram, runProgram } from '../program/core.js'
import { learnComposition } from './index.js'

const field = (s) =>
  typeof s === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/.test(s) && !['constructor', 'prototype'].includes(s)
const unresolved = (code, detail = {}) => ({ status: 'escalate', code, verified: false, ...detail })
function inputs(values) {
  bounded(values)
  check(
    values &&
      typeof values === 'object' &&
      !Array.isArray(values) &&
      Object.keys(values).length > 0 &&
      Object.keys(values).length <= 32 &&
      Object.keys(values).every(field),
    'COMPOSITION',
    'Expected one to 32 named inputs',
  )
  return structuredClone(values)
}

// The registry is a host capability. The planner can pick only existing
// immutable graphs. Parameter identifiers define the shared field vocabulary.
function linker(registry, values, pins) {
  const tools = {},
    names = new Map(),
    steps = [],
    used = [],
    params = Object.keys(values)
  const taken = new Set(params)
  let seq = 0
  function invoke(name, refs) {
    if (!names.has(name)) {
      const skill = registry.resolve(name)
      check(
        pins === undefined || (pins && Object.hasOwn(pins, name) && pins[name] === skill.id),
        'STALE',
        'Missing or stale skill pin',
      )
      check(!lowerProgram(skill.program).effects, 'CAPABILITY', 'A transferable skill must be pure')
      const alias = 'operation' + names.size
      tools[alias] = skill.program
      names.set(name, alias)
      used.push({ name, id: skill.id })
    }
    let label
    do {
      label = 'result' + seq++
    } while (taken.has(label))
    taken.add(label)
    steps.push([label, names.get(name), ...refs])
    return label
  }
  async function finish() {
    const program = compileTrace({ params, steps }, tools)
    const value = await runProgram(
      program,
      params.map((k) => values[k]),
    )
    return { status: 'completed', verified: false, used, program, value }
  }
  return { invoke, finish }
}

// Work backwards from a requested field, sharing common upstream results.
// Refuse version conflicts, missing inputs and cycles instead of guessing.
export async function composeGoal(registry, { goal, values, pins }) {
  check(field(goal), 'COMPOSITION', 'Invalid goal')
  values = inputs(values)
  check(!Object.hasOwn(values, goal), 'COMPOSITION', 'Goal already supplied')
  const available = new Map()
  for (const { name } of registry.list()) {
    if (pins !== undefined && !Object.hasOwn(pins ?? {}, name)) continue
    const key = name.split('@')[0]
    if (!available.has(key)) available.set(key, [])
    available.get(key).push(name)
  }
  const ref = new Map(Object.keys(values).map((k) => [k, k]))
  const active = new Set(),
    link = linker(registry, values, pins)
  let failure
  function solve(key) {
    if (ref.has(key)) return ref.get(key)
    const names = available.get(key) ?? []
    if (!names.length) failure = unresolved('MISSING_INPUT', { field: key })
    else if (names.length !== 1) failure = unresolved('AMBIGUOUS', { field: key, choices: names })
    else if (active.has(key)) failure = unresolved('CYCLE', { field: key })
    else if (active.size >= 32 || ref.size >= 96) failure = unresolved('LIMIT')
    if (failure) return
    active.add(key)
    const name = names[0],
      { program } = registry.resolve(name)
    const args = []
    for (const param of program.functions[program.entry].params) {
      args.push(solve(param))
      if (failure) return
    }
    active.delete(key)
    const label = link.invoke(name, args)
    ref.set(key, label)
    return label
  }
  solve(goal)
  return failure ?? link.finish()
}

// Translate a previously unseen command into calls to known skills. The
// previous output flows into the next first argument. Other inputs bind by name.
export function learnWorkflow(registry, rows) {
  const engine = learnComposition(rows)
  const pins = Object.create(null)
  for (const name of new Set(rows.flatMap((r) => r.output))) {
    const { id, program } = registry.resolve(name)
    check(
      program.functions[program.entry].params.length > 0,
      'COMPOSITION',
      'A pipeline stage requires an input',
    )
    pins[name] = id
  }
  async function run({ input, initial, values }) {
    values = inputs(values)
    check(field(initial) && Object.hasOwn(values, initial), 'COMPOSITION', 'Missing initial field')
    const actions = await engine.run(input)
    if (!actions.output) return actions
    if (actions.output.length > 64) return unresolved('LIMIT')
    const link = linker(registry, values, pins)
    let last = initial
    for (const name of actions.output) {
      const { program } = registry.resolve(name)
      const extra = program.functions[program.entry].params.slice(1)
      for (const k of extra) if (!Object.hasOwn(values, k)) return unresolved('MISSING_INPUT', { field: k })
      last = link.invoke(name, [last, ...extra])
    }
    return { ...(await link.finish()), actions: actions.output }
  }
  return { run, stats: engine.stats }
}

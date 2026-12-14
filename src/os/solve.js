import { check, Fault } from '../core.js'
import { lowerProgram, runProgram, bounded } from '../program/core.js'
import { isDeepStrictEqual as equal } from 'node:util'
import { search, lower } from '../synthesis/search.js'
import { sha256, pack } from '../store/sync.js'
const binary = ['add', 'sub', 'mul', 'div', 'min', 'max']
const supported = (op) => binary.includes(op)
const named = (s) =>
  typeof s === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(s) && !['constructor', 'prototype'].includes(s)
// For bounded JSON inputs, ignore record insertion order at every depth.
// Emit signed zero as a number so no user-supplied record can impersonate it.
export function inputKey(args) {
  const json = JSON.stringify(args, (_, value) => {
    if (Object.is(value, -0)) return JSON.rawJSON('-0')
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value).sort()
      return Object.fromEntries(keys.map((key) => [key, value[key]]))
    }
    return value
  })
  return sha256(json)
}
export function validateExamples(rows, n, min = 0) {
  check(Array.isArray(rows) && rows.length >= min && rows.length <= 64, 'TESTS', 'Invalid example count')
  const seen = new Set()
  for (const row of rows) {
    check(
      row && Object.hasOwn(row, 'expect') && Array.isArray(row.args) && row.args.length === n,
      'TESTS',
      'Supply args and expect',
    )
    bounded(row)
    const k = inputKey(row.args)
    check(!seen.has(k), 'TESTS', 'Use distinct inputs')
    seen.add(k)
  }
}
export function generateInputs(args, count = 12) {
  check(
    Array.isArray(args) &&
      args.length <= 32 &&
      args.every(Number.isFinite) &&
      Number.isInteger(count) &&
      count > 0 &&
      count <= 32,
    'TESTS',
    'Expected numeric seed arguments',
  )
  const rows = new Map()
  for (const t of [0, 1, -1, 2, -2, 0.5, 10, 100]) {
    for (let i = 0; i < args.length; i++) {
      const row = args.slice()
      row[i] = t
      if (!equal(row, args)) rows.set(pack(row), row)
      if (rows.size === count) return [...rows.values()]
    }
  }
  return [...rows.values()]
}
export async function makeTests(program, { seed, count = 12, reference } = {}) {
  const info = lowerProgram(program)
  check(!info.effects, 'CAPABILITY', 'Generate tests only for pure programs')
  const n = info.code[info.entry][0]
  if (reference) {
    const ref = lowerProgram(reference)
    check(!ref.effects && ref.code[ref.entry][0] === n, 'TESTS', 'Reference must be pure with the same arity')
  }
  const args = seed ?? Array.from({ length: n }, (_, i) => i + 3)
  check(args.length === n, 'TESTS', 'Incorrect seed length')
  const tests = []
  for (const input of generateInputs(args, count)) {
    try {
      tests.push({ args: input, expect: await runProgram(reference ?? program, input, { budget: 20000 }) })
    } catch (e) {
      if (!['DOMAIN', 'TYPE', 'KEY'].includes(e.code)) throw e
    }
  }
  return tests
}
export async function grade(program, tests, budget = 20000) {
  let passed = 0
  for (const { args, expect } of tests) {
    let actual
    try {
      actual = await runProgram(program, args, { budget })
    } catch (e) {
      if (!(e instanceof Fault)) throw e
      return { passed, failed: { args, expect, error: e.code } }
    }
    if (!equal(actual, expect)) return { passed, failed: { args, expect, actual } }
    passed++
  }
  return { passed }
}
function lowerFormula(params, tree) {
  const slots = params.slice(),
    nodes = []
  let slot = 0
  for (const [op, ...idx] of lower(
    tree,
    params.map(() => 'num'),
  )) {
    while (slots.includes('s' + slot)) slot++
    const key = 's' + slot++
    nodes.push([key, op, ...idx.map((i) => slots[i])])
    slots.push(key)
  }
  const p = { version: 3, entry: 'main', functions: { main: { params, nodes, out: slots.at(-1) } } }
  lowerProgram(p)
  return p
}
export async function buildProgram({ params, examples, checks, operators = binary, maxOps = 3 }) {
  check(
    Array.isArray(params) &&
      params.length >= 1 &&
      params.length <= 4 &&
      new Set(params).size === params.length &&
      params.every(named),
    'REQUEST',
    'Supply one to four named parameters',
  )
  validateExamples(examples, params.length, 2)
  validateExamples(checks, params.length, 1)
  validateExamples([...examples, ...checks], params.length, 3)
  check(
    Array.isArray(operators) &&
      operators.length &&
      operators.length <= 6 &&
      new Set(operators).size === operators.length &&
      operators.every(supported) &&
      Number.isInteger(maxOps) &&
      maxOps > 0 &&
      maxOps <= 3,
    'REQUEST',
    'Invalid search grammar',
  )
  check(
    [...examples, ...checks].every((r) => r.args.every(Number.isFinite) && Number.isFinite(r.expect)),
    'TYPE',
    'Synthesis uses finite numbers',
  )
  const found = search(
    {
      unit: 'num',
      examples: examples.map((r) => ({ output: r.expect })),
      sources: params,
      operators,
      maxOps,
      budget: 20000,
      tolerance: 0,
    },
    params.map(() => 'num'),
    examples.map((r) => r.args),
  )
  if (found.status !== 'candidate') {
    const result = { status: 'escalate', code: found.status.toUpperCase(), search: found.stats }
    if (found.ties) {
      const choices = found.ties.map((t) => lowerFormula(params, t))
      result.question = await distinguish(choices, examples)
    }
    return result
  }
  const program = lowerFormula(params, found.winner)
  const independent = await grade(program, checks)
  if (independent.failed) return { status: 'escalate', code: 'COUNTEREXAMPLE', ...independent }
  return { program, search: found.stats }
}
async function distinguish(programs, examples) {
  for (const args of generateInputs(examples[0].args, 24)) {
    if (examples.some((e) => equal(e.args, args))) continue
    try {
      const predictions = await Promise.all(programs.map((p) => runProgram(p, args, { budget: 10000 })))
      if (!equal(predictions[0], predictions[1])) return { args, predictions }
    } catch (e) {
      if (!(e instanceof Fault)) throw e
    }
  }
}
function repairKey(program) {
  const { code } = lowerProgram(program)
  return sha256(
    pack([
      'op-repair',
      code.map(([n, ops, out]) => [
        n,
        ops.map(([op, p, refs]) => [op, op === 'const' ? typeof p : p, refs]),
        out,
      ]),
    ]),
  )
}
export async function repairProgram(program, tests, experience, maxEdits = 1) {
  check([1, 2].includes(maxEdits), 'REQUEST', 'Repair radius must be one or two')
  const info = lowerProgram(program),
    n = info.code[info.entry][0]
  check(!info.effects, 'CAPABILITY', 'Repair requires a pure program')
  validateExamples(tests, n, 2)
  check(
    tests.every((r) => r.args.every(Number.isFinite) && Number.isFinite(r.expect)),
    'TYPE',
    'Numeric repairs require numerical examples',
  )
  const before = await grade(program, tests)
  if (!before.failed) return { program, changed: false }
  const candidates = []
  const family = repairKey(program),
    hint = experience.lookup(family)
  for (const [f, fn] of Object.entries(program.functions)) {
    for (const [i, [id, op]] of fn.nodes.entries()) {
      if (!supported(op)) continue
      for (const to of binary) if (to !== op) candidates.push({ f, i, id, op, to, tag: op + '-' + to })
    }
  }
  check(
    candidates.length <= 320 && candidates.length * tests.length <= 5000,
    'LIMIT',
    'Repair budget exceeded',
  )
  const tag = (group) => group.map((c) => c.tag).join('_')
  let tried = 0
  const layers = [candidates.map((c) => [c])]
  if (maxEdits === 2) layers.push(null)
  for (let layer of layers) {
    if (!layer) {
      layer = []
      for (const [i, a] of candidates.entries())
        for (const b of candidates.slice(i + 1)) {
          if (a.f === b.f && a.i === b.i) continue
          layer.push([a, b])
          check(layer.length * tests.length <= 12000, 'LIMIT', 'Repair pair budget exceeded')
        }
    }
    layer.sort((a, b) => Number(tag(b) === hint) - Number(tag(a) === hint))
    let selected
    for (const group of layer) {
      const p = structuredClone(program)
      const edits = []
      for (const c of group) {
        p.functions[c.f].nodes[c.i][1] = c.to
        edits.push({ function: c.f, node: c.id, from: c.op, to: c.to })
      }
      const report = await grade(p, tests, 10000)
      tried++
      if (report.failed) continue
      if (selected)
        return {
          status: 'escalate',
          code: 'AMBIGUOUS',
          question: await distinguish([selected.program, p], tests),
          tried,
        }
      selected = {
        program: p,
        changed: true,
        ...(edits.length === 1 ? { edit: edits[0] } : {}),
        edits,
        lesson: { family, tag: tag(group) },
        rank: tried,
        usedMemory: tag(group) === hint,
      }
    }
    if (selected) return { ...selected, tried }
  }
  return { status: 'escalate', code: 'UNSOLVED', failed: before.failed, tried }
}

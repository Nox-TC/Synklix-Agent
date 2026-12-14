import { readFileSync } from 'node:fs'
import { isDeepStrictEqual as equal } from 'node:util'
import { check } from '../core.js'
import { buildProgram, grade, validateExamples } from '../os/solve.js'
import { lowerProgram, bounded, relinkFunction } from '../program/core.js'
import { createFastRuntime } from '../fast/index.js'
import { graphRepository } from '../versions/index.js'
import { sha256, pack } from '../store/sync.js'
const weights = JSON.parse(readFileSync(new URL('../../models/synthesis/weights.json', import.meta.url)))
const dense = (w, b, x) => w.map((row, i) => row.reduce((s, n, j) => s + n * x[j], b[i]))
const exact = /^[a-z][a-z0-9_]{0,30}@[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/
const pinName = (name) => {
  check(
    typeof name === 'string' && exact.test(name),
    'SKILL',
    'Use a lowercase operation name and an exact version',
  )
  return name.replace('@', '-')
}
export function prior(examples) {
  const features = Array(16).fill(0)
  for (const { args, expect: y } of examples) {
    const [a, b = 0] = args
    const row = [a + b, a - b, a * b, b ? a / b : 0, Math.min(a, b), Math.max(a, b)].flatMap((x) => [
      Number(x === y),
      Number.isFinite(x) ? Math.abs(x - y) / (1 + Math.abs(x) + Math.abs(y)) : 1,
    ])
    row.push(Math.min(1, Math.abs(y) / 20), Number(y < 0), Number(y === a || y === b), args.length / 4)
    row.forEach((v, i) => {
      features[i] += Number.isFinite(v) ? v / examples.length : 0
    })
  }
  const [w, b, u, d] = weights.params
  const scores = dense(
    u,
    d,
    dense(w, b, features).map((x) => Math.max(0, x)),
  )
  return weights.ops
    .map((op, i) => ({ op, score: scores[i] }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.op)
}
export function createNeuralRuntime({ directory, workers = 2 } = {}) {
  const repo = directory ? graphRepository(directory) : null
  const local = new Map(),
    progress = new Map()
  const engine = createFastRuntime({ workers, hotThreshold: 1 })
  let closed = false
  const open = () => check(!closed, 'CLOSED', 'Runtime closed')
  function resolve(name) {
    open()
    const key = pinName(name)
    const id = repo ? repo.head(key) : local.get(name)?.id
    check(id, 'MISSING', 'No such operation')
    const program = repo ? repo.checkout(id) : structuredClone(local.get(name).program)
    check(!lowerProgram(program).effects, 'CAPABILITY', 'Only pure operations can be used')
    return { id, name, program }
  }
  function list() {
    open()
    if (!repo) return [...local].map(([name, v]) => ({ name, id: v.id }))
    return Object.entries(repo.branches())
      .map(([k, id]) => ({ name: k.replace('-', '@'), id }))
      .filter((v) => exact.test(v.name))
  }
  async function publish({ name, program, checks }) {
    open()
    const key = pinName(name),
      copy = structuredClone(program)
    const meta = lowerProgram(copy)
    check(!meta.effects, 'CAPABILITY', 'Skill packages must be pure')
    const tests = structuredClone(checks)
    bounded(tests)
    validateExamples(tests, meta.code[meta.entry][0], 2)
    const result = await grade(copy, tests)
    check(!result.failed, 'COUNTEREXAMPLE', 'Program failed contract')
    const receipt = await engine.run(
      copy,
      tests.map((x) => x.args),
      { verify: true },
    )
    check(
      equal(
        receipt.values,
        tests.map((x) => x.expect),
      ),
      'PARITY',
      'Accelerated path disagrees',
    )
    open()
    const existing = repo ? repo.head(key) : local.get(name)
    let id
    if (existing) {
      const current = resolve(name)
      check(equal(current.program, copy), 'CONFLICT', 'A package version cannot be overwritten')
      id = current.id
    } else if (repo) id = repo.commit(copy, { branch: key, message: 'Verified skill ' + name })
    else {
      id = sha256(pack(copy))
      local.set(name, { id, program: copy })
    }
    return { name, id, tests: tests.length, route: receipt.route, verified: true }
  }
  async function learn(spec) {
    open()
    bounded(spec)
    const q = structuredClone(spec)
    pinName(q.name)
    check(
      Array.isArray(q.params) && Array.isArray(q.examples) && Array.isArray(q.checks) && q.checks.length >= 2,
      'TESTS',
      'At least two independent checks required',
    )
    validateExamples(q.examples, q.params.length, 3)
    check(
      q.examples.every((r) => r.args.every(Number.isFinite) && Number.isFinite(r.expect)),
      'TYPE',
      'Numerical examples required',
    )
    const priority = prior(q.examples)
    if (q.operators)
      check(
        Array.isArray(q.operators) && q.operators.length && q.operators.every((k) => priority.includes(k)),
        'REQUEST',
        'Invalid operators',
      )
    const operators = priority.filter((op) => !q.operators || q.operators.includes(op))
    const found = await buildProgram({ ...q, operators })
    if (!found.program) return { ...found, priority }
    const { program } = found
    const reg = await publish({ name: q.name, program, checks: [...q.examples, ...q.checks] })
    return {
      status: 'learned',
      ...reg,
      priority,
      search: found.search,
      operations: program.functions.main.nodes.map((n) => n[1]),
    }
  }
  async function invoke(name, rows, { id, verify = true } = {}) {
    const entry = resolve(name)
    if (id !== undefined) check(id === entry.id, 'STALE', 'Skill pin changed')
    const result = await engine.run(entry.program, rows, { verify })
    return { ...result, name, id: entry.id }
  }
  // Import an immutable skill as an opcode. Keep caller names and pins separate.
  function link(program, pins) {
    open()
    const out = structuredClone(program)
    const assigned = new Map()
    let serial = 0
    for (const f of Object.values(out.functions)) {
      for (const node of f.nodes) {
        if (node[1] !== 'skill') continue
        const name = node[2]
        check(typeof name === 'string' && pins && Object.hasOwn(pins, name), 'PIN', 'Missing skill pin')
        if (!assigned.has(name)) {
          const entry = resolve(name)
          check(pins[name] === entry.id, 'STALE', 'Mismatched pin')
          const names = new Map()
          for (const key of Object.keys(entry.program.functions)) {
            let to
            do {
              to = 'skill' + serial++
            } while (Object.hasOwn(out.functions, to))
            names.set(key, to)
          }
          for (const [key, def] of Object.entries(entry.program.functions))
            out.functions[names.get(key)] = relinkFunction(def, names)
          assigned.set(name, names.get(entry.program.entry))
        }
        node[1] = 'call'
        node[2] = assigned.get(name)
      }
    }
    check(!lowerProgram(out).effects, 'CAPABILITY', 'Linked program must be pure')
    return out
  }
  // Automatic promotion is opt-in. The host supplies verified input/output pairs,
  // and a fixed prefix/suffix split prevents probes from selecting a winner.
  async function observe(name, params, row) {
    open()
    pinName(name)
    const prev = progress.get(name) ?? { params: structuredClone(params), data: [] }
    check(equal(prev.params, params), 'CONFLICT', 'Changed skill signature')
    check(
      row && Array.isArray(row.args) && row.args.every(Number.isFinite) && Number.isFinite(row.expect),
      'TYPE',
      'Numerical examples required',
    )
    const data = [...prev.data, structuredClone(row)]
    validateExamples(data, params.length)
    check(
      data.length <= 24 && (progress.size < 256 || progress.has(name)),
      'LIMIT',
      'Observation budget exceeded',
    )
    progress.set(name, { params: prev.params, data })
    if (data.length < 6) return { status: 'collecting', count: data.length }
    const attempt = await learn({ name, params, examples: data.slice(0, -2), checks: data.slice(-2) })
    if (attempt.status === 'learned' || data.length === 24) progress.delete(name)
    return attempt
  }
  return {
    learn,
    publish,
    resolve,
    list,
    invoke,
    observe,
    link,
    stats: () => engine.stats(),
    close: async () => {
      closed = true
      await engine.close()
    },
  }
}

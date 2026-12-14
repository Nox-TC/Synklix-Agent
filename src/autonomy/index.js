import { isDeepStrictEqual as equal } from 'node:util'
import { check, Fault } from '../core.js'
import { bounded, runProgram } from '../program/core.js'
import { buildProgram } from '../os/solve.js'
import { composeGoal } from '../composition/skills.js'
import { compileTrace } from '../trace/index.js'
import { analyze, createProofs, digest, retain } from './proofs.js'
import { identity, openStore } from './store.js'

const field = (x) =>
  typeof x === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/.test(x) && !['constructor', 'prototype'].includes(x)
const valid = (ok, why) => check(ok, 'AUTONOMY', why)
const escalate = (code, extra = {}) => ({ status: 'escalate', verified: false, code, ...extra })

// A field can have several implementations. Filter out impossible paths,
// then prefer short derivations, explicit approval, local origin and evidence.
// Equal scores stay ambiguous so the composer can explain the conflict.
function select(skills, values) {
  const depths = new Map(Object.keys(values).map((k) => [k, 0]))
  const depth = (s) => 1 + Math.max(0, ...s.params.map((p) => depths.get(p) ?? Infinity))
  const active = [...skills.values()].filter((s) => s.vote >= 0)
  for (let i = 0; i < 32; i++) {
    let changed = false
    for (const s of active) {
      const d = depth(s)
      if (d < (depths.get(s.goal) ?? Infinity)) {
        depths.set(s.goal, d)
        changed = true
      }
    }
    if (!changed) break
  }
  const choices = new Map()
  for (const s of active) {
    if (depth(s) !== (depths.get(s.goal) ?? Infinity)) continue
    const score = s.vote * 1000 + Number(s.local) * 100 + s.evidence
    const prev = choices.get(s.goal)
    if (!prev || score > prev.score) choices.set(s.goal, { score, items: [s] })
    else if (score === prev.score) prev.items.push(s)
  }
  return new Map([...choices.values()].flatMap(({ items }) => items.map((s) => [s.goal + '@' + s.id, s])))
}

export function createAutonomy({ directory, project = 'default', share = false } = {}) {
  valid(
    typeof project === 'string' && project.length > 0 && project.length <= 512 && project.isWellFormed(),
    'Invalid project',
  )
  valid(directory === undefined || (typeof directory === 'string' && directory.length), 'Invalid directory')
  valid(typeof share === 'boolean', 'Invalid sharing policy')
  const store = openStore({ directory, project, share })
  const proofs = createProofs(),
    plans = new Map(),
    cache = new Map()
  const counts = { learned: 0, solved: 0, cacheHits: 0, corrections: 0, rejected: 0 }
  let closed = false,
    serial = Promise.resolve()
  const open = () => check(!closed, 'CLOSED', 'Autonomy closed')
  function enqueue(fn) {
    return async (input) => {
      open()
      valid(input && typeof input === 'object', 'Expected a job')
      const copy = structuredClone(input)
      const task = serial.then(() => fn(copy))
      serial = task.catch(() => {})
      return task
    }
  }

  async function prepare(q) {
    valid(field(q?.goal), 'Supply a named goal')
    valid(q.share === undefined || typeof q.share === 'boolean', 'Invalid sharing preference')
    valid(
      [q.program, q.steps, q.examples].filter((x) => x !== undefined).length === 1,
      'Supply one graph, trace or set of numeric examples',
    )
    let program = q.program,
      checks = q.checks
    if (q.examples !== undefined) {
      const proposal = await buildProgram(q)
      if (!proposal.program) return { ...proposal, verified: false }
      program = proposal.program
      checks = [...q.examples, ...q.checks]
    } else if (q.steps !== undefined) program = compileTrace(q)
    const report = await proofs.verify({ program, checks })
    if (!report.verified) return escalate('COUNTEREXAMPLE', { report })
    return { ...identity(q.goal, program), program, evidence: report.passed, publish: q.share !== false }
  }
  async function observe(q) {
    const item = await prepare(q)
    if (!item.program) return item
    const { id, goal, evidence } = item
    store.atomic(() => {
      check(!store.blocked(id), 'BLOCKED', 'Rejected skill requires explicit approval')
      store.learn(item)
    })
    counts.learned++
    return { status: 'learned', verified: true, goal, id, checks: evidence }
  }

  async function observeJob({ q, result }) {
    const skipped = { status: 'skipped' }
    if (
      !['completed', 'recorded', 'published', 'learned', 'verified'].includes(result?.status) ||
      result.verified === false ||
      !q
    )
      return skipped
    const program = result.program ?? q.program
    if (!program) return skipped
    const name = typeof q.name === 'string' ? q.name.split('@')[0] : undefined
    const goal = q.goal ?? name ?? q.function ?? program.functions?.[program.entry]?.out
    const checks =
      q.op === 'trace'
        ? [{ args: q.args, expect: q.expect }]
        : q.op === 'discover'
          ? q.observations
          : q.checks
    if (!field(goal) || !Array.isArray(checks) || !checks.length) return skipped
    return observe({ goal, program, checks, share: q.share })
  }

  async function learn(history) {
    valid(
      Array.isArray(history) && history.length > 0 && history.length <= 128,
      'Expected one to 128 historical jobs',
    )
    const results = []
    for (const row of history) {
      try {
        results.push(await observeJob({ q: row?.request, result: row?.result }))
      } catch (e) {
        if (!(e instanceof Fault)) throw e
        results.push({ status: 'rejected', code: e.code })
      }
    }
    const learned = results.filter((r) => r.status === 'learned').length
    return { status: 'completed', learned, results }
  }

  async function solve(q) {
    const { goal, values, checks } = q
    valid(
      field(goal) && values && typeof values === 'object' && !Array.isArray(values),
      'Supply goal and values',
    )
    bounded(values)
    const args = Object.values(values)
    const candidates = select(store.catalog(), values)
    const key = digest([goal, Object.keys(values), [...candidates.keys()]])
    let plan = plans.get(key),
      value,
      route = 'compose'
    if (!plan) {
      const linked = await composeGoal(
        {
          list: () => [...candidates.keys()].map((name) => ({ name })),
          resolve: (name) => candidates.get(name),
        },
        { goal, values },
      )
      if (!linked.program) return linked
      const { shape, inputs } = analyze(linked.program)
      plan = { program: linked.program, used: linked.used, shape, inputs }
      retain(plans, key, plan, 32)
      value = linked.value
    }
    const row = digest([plan.shape, plan.inputs(args)])
    if (value === undefined && cache.has(row)) {
      route = 'cache'
      counts.cacheHits++
      value = cache.get(row)
    } else if (value === undefined) {
      route = 'execute'
      value = await runProgram(plan.program, args)
    }

    const current = Object.hasOwn(q, 'expect')
    if (current) {
      bounded(q.expect)
      if (!equal(value, q.expect)) return escalate('COUNTEREXAMPLE')
    }
    const report = checks === undefined ? null : await proofs.verify({ program: plan.program, checks })
    if (report && !report.verified) return escalate('COUNTEREXAMPLE', { report })
    // Passing other examples cannot certify a previously unseen result.
    const verified = current || Boolean(checks?.some((r) => equal(r.args, args) && equal(r.expect, value)))
    if (verified) {
      store.atomic(() => store.record(goal))
      retain(cache, row, value, 64)
    }
    counts.solved++
    return structuredClone({
      status: 'completed',
      goal,
      program: plan.program,
      used: plan.used,
      value,
      route,
      verified,
      ...(report && { report }),
    })
  }

  async function feedback({ goal, id, accepted, correction }) {
    valid(field(goal) && typeof accepted === 'boolean' && !(accepted && correction), 'Invalid feedback')
    const item = correction ? await prepare({ ...correction, goal }) : undefined
    if (item && !item.program) return item
    valid(!item || item.id !== id, 'Correction must change the skill')
    store.atomic(() => {
      check(store.catalog().get(id)?.goal === goal, 'STALE', 'Unknown skill for this goal')
      store.vote(id, accepted)
      if (item) {
        store.learn(item)
        store.vote(item.id, true)
      }
    })
    if (!accepted) counts.rejected++
    if (item) counts.corrections++
    return { status: item ? 'corrected' : 'recorded', goal, id: item?.id ?? id }
  }
  function predict({ after } = {}) {
    open()
    const history = store.history()
    const prev = after ?? history.at(-1)
    if (!prev) return null
    valid(field(prev), 'Invalid prior goal')
    const active = new Set([...store.catalog().values()].filter((s) => s.vote >= 0).map((s) => s.goal))
    const votes = new Map()
    let total = 0
    for (let i = 1; i < history.length; i++)
      if (history[i - 1] === prev) {
        total++
        const next = history[i]
        if (active.has(next)) votes.set(next, (votes.get(next) ?? 0) + 1)
      }
    for (const [goal, support] of votes)
      if (support >= 2 && support / total >= 0.75)
        return { after: prev, goal, support, confidence: support / total }
    return null
  }
  const job = enqueue(observeJob)
  return {
    learn: enqueue(learn),
    observe: enqueue(observe),
    observeJob: (q, result) => job({ q, result }),
    solve: enqueue(solve),
    verify: enqueue(proofs.verify),
    feedback: enqueue(feedback),
    predict,
    list() {
      open()
      return [...store.catalog().values()].map(({ program, ...metadata }) => structuredClone(metadata))
    },
    stats() {
      open()
      return { ...counts, ...proofs.stats(), skills: store.catalog().size, cache: cache.size }
    },
    async close() {
      if (closed) return
      closed = true
      await serial
      proofs.clear()
      plans.clear()
      cache.clear()
      store.close()
    },
  }
}

import { check } from '../core.js'
import { bounded } from '../program/core.js'
import { compileTrace } from '../trace/index.js'
import { grade, validateExamples } from '../os/solve.js'
import { identity } from '../autonomy/store.js'
import { replay, valid, skipRecord } from './records.js'
import { slices, template } from './slices.js'

function accumulate(groups, job, record, slice) {
  const { inputs, key, selected, root, code } = slice
  if (!inputs.length || inputs.length > 32) return
  if (!groups.has(key))
    groups.set(key, { key, code, rows: [], sources: new Map(), arguments: new Set(), results: new Set() })
  const g = groups.get(key)
  // Repeated calls inside a job are one source. Varying an unrelated
  // argument or changing a JSON object's key order adds no support.
  if (g.lastSource === record) return
  g.lastSource = record
  const tuple = inputs.map((name) => job.keys.get(name)).join(',')
  if (g.arguments.has(tuple)) return
  g.sources.set(record, selected)
  g.arguments.add(tuple)
  g.results.add(job.keys.get(root))
  g.rows.push({
    root,
    inputs,
    args: inputs.map((name) => job.values.get(name)),
    expect: job.values.get(root),
  })
}

function contained(g, larger) {
  if (g.code.length >= larger.code.length) return false
  for (const [source, steps] of g.sources) {
    const superset = larger.sources.get(source)
    if (!superset || ![...steps].every((k) => superset.has(k))) return false
  }
  return true
}

async function extract(g, tools, threshold) {
  const { params, steps, goal } = template(g)
  const program = compileTrace({ params, steps }, tools)
  const checks = g.rows.map(({ args, expect }) => ({ args, expect }))
  bounded(checks)
  validateExamples(checks, params.length, threshold)
  const result = await grade(program, checks)
  check(!result.failed, 'COUNTEREXAMPLE', 'Extracted skill failed independent replay')
  return {
    ...identity(goal, program),
    program,
    steps: steps.length,
    support: checks.length,
    operations: steps.map((s) => s[1]),
    verified: true,
    learned: false,
    checks,
  }
}

export async function discoverSkills(
  records,
  { autonomy, tools = {}, threshold = 3, minSteps = 2, maxSteps = 8, limit = 8 } = {},
) {
  valid(Array.isArray(records) && records.length > 0 && records.length <= 64, 'Expected one to 64 jobs')
  valid(Number.isInteger(threshold) && threshold >= 3 && threshold <= 64, 'Invalid support threshold')
  valid(
    Number.isInteger(minSteps) &&
      Number.isInteger(maxSteps) &&
      minSteps >= 2 &&
      minSteps <= maxSteps &&
      maxSteps <= 16,
    'Use two to 16 steps',
  )
  valid(Number.isInteger(limit) && limit > 0 && limit <= 32, 'Invalid skill limit')
  valid(
    !autonomy || (typeof autonomy.list === 'function' && typeof autonomy.observe === 'function'),
    'Expected a host autonomy engine',
  )
  valid(tools && typeof tools === 'object' && !Array.isArray(tools), 'Invalid host tool catalog')
  records = structuredClone(records)
  tools = structuredClone(tools)
  bounded(records)
  bounded(tools)
  const groups = new Map()
  const stats = {
    records: records.length,
    replayed: 0,
    skipped: 0,
    visited: 0,
    patterns: 0,
    eligible: 0,
    subsumed: 0,
    existing: 0,
    blocked: 0,
    conflicts: 0,
    learned: 0,
  }
  for (const [i, row] of records.entries()) {
    const job = await replay(row, tools)
    if (!job) {
      stats.skipped++
      continue
    }
    stats.replayed++
    for (const slice of slices(job, minSteps, maxSteps, stats)) accumulate(groups, job, i, slice)
  }
  stats.patterns = groups.size
  const score = (g) => (g.code.length - 1) * g.rows.length
  const ranked = [...groups.values()]
    .filter((g) => g.rows.length >= threshold && g.results.size >= 2)
    .sort((a, b) => score(b) - score(a) || b.code.length - a.code.length || a.key.localeCompare(b.key))
  stats.eligible = ranked.length
  const chosen = []
  for (const g of ranked) {
    if (chosen.some((big) => contained(g, big))) stats.subsumed++
    else if (chosen.length < limit) chosen.push(g)
  }
  // Validate all selected candidates before attempting any host writes.
  const unique = new Map()
  for (const g of chosen) {
    const candidate = await extract(g, tools, threshold)
    if (!unique.has(candidate.id)) unique.set(candidate.id, candidate)
  }
  const prepared = [...unique.values()]
  const skills = []
  const catalog = autonomy?.list() ?? []
  for (const { checks, ...skill } of prepared) {
    const old = catalog.find((s) => s.id === skill.id)
    if (old?.vote === -1) {
      stats.blocked++
      continue
    }
    if (old) stats.existing++
    else if (autonomy) {
      if ([...catalog, ...prepared].some((s) => s.goal === skill.goal && s.id !== skill.id)) {
        stats.conflicts++
        continue
      }
      const result = await autonomy.observe({
        goal: skill.goal,
        program: skill.program,
        checks,
        share: false,
      })
      check(result.verified && result.id === skill.id, 'STALE', 'Unexpected skill identity')
      skill.learned = true
      stats.learned++
    }
    skills.push(skill)
  }
  return { status: skills.length ? 'discovered' : 'collecting', skills, stats }
}

// Opt-in, session-local window. Serialize observations so concurrent callers
// cannot promote the same skill twice. Only commit the window after replay.
export function createSkillDiscovery({ capacity = 16, tools = {}, ...options } = {}) {
  valid(
    Number.isInteger(capacity) && capacity >= 3 && capacity <= 64 && (options.threshold ?? 3) <= capacity,
    'Invalid discovery window',
  )
  const config = { ...options, tools: structuredClone(tools) }
  let history = [],
    serial = Promise.resolve()
  function enqueue(work) {
    const task = serial.then(work)
    serial = task.catch(() => {})
    return task
  }
  return {
    async observe(record) {
      const row = structuredClone(record)
      bounded(row)
      return enqueue(async () => {
        if (skipRecord(row)) return { status: 'skipped', skills: [], stats: { retained: history.length } }
        const candidate = [...history, row].slice(-capacity)
        // The entire retained window must fit the normal discovery budget.
        while (candidate.length > 1) {
          try {
            bounded(candidate)
            break
          } catch (e) {
            if (e.code !== 'LIMIT') throw e
            candidate.shift()
          }
        }
        const result = await discoverSkills(candidate, config)
        history = candidate
        result.stats.retained = history.length
        return result
      })
    },
    clear: () =>
      enqueue(() => {
        history = []
      }),
  }
}

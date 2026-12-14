import { isDeepStrictEqual as equal } from 'node:util'
import { check } from '../core.js'
import { compileTrace } from '../trace/index.js'
import { runProgram } from '../program/core.js'
import { inputKey } from '../os/solve.js'

export const valid = (ok, why) => check(ok, 'DISCOVERY', why)
const object = (value) => value && typeof value === 'object' && !Array.isArray(value)
const ownFields = (row, fields) => object(row) && Object.keys(row).every((k) => fields.includes(k))
const common = ['out', 'expect', 'status', 'verified']

// Tool logs describe data flow explicitly. Never infer a dependency from
// coincidentally equal run-time values, or embed a literal in the learned graph.
function trace(row) {
  if (!Object.hasOwn(row, 'calls')) {
    valid(ownFields(row, [...common, 'params', 'args', 'steps', 'observed']), 'Invalid trace fields')
    return row
  }
  valid(
    ownFields(row, [...common, 'inputs', 'calls']) && object(row.inputs) && Array.isArray(row.calls),
    'Expected inputs and calls',
  )
  const steps = [],
    observed = []
  for (const call of row.calls) {
    valid(
      ownFields(call, ['id', 'tool', 'refs', 'result']) &&
        Array.isArray(call.refs) &&
        Object.hasOwn(call, 'result'),
      'Expected a tool call with argument references and result',
    )
    steps.push([call.id, call.tool, ...call.refs])
    observed.push(call.result)
  }
  return { params: Object.keys(row.inputs), args: Object.values(row.inputs), steps, observed, out: row.out }
}

export const skipRecord = (row) =>
  row?.verified === false || ['failed', 'rejected', 'escalate', 'cancelled'].includes(row?.status)

export async function replay(row, tools) {
  valid(object(row), 'Expected a trace or tool log')
  if (skipRecord(row)) return null
  valid(
    (row.verified === undefined || row.verified === true) &&
      (row.status === undefined || ['completed', 'recorded', 'verified'].includes(row.status)) &&
      Object.hasOwn(row, 'expect'),
    'Supply a successful job with an expected output',
  )
  const { params, args, steps, out, observed } = trace(row)
  valid(Array.isArray(steps) && steps.length <= 64, 'At most 64 steps per job')
  const program = compileTrace({ params, steps, ...(out === undefined ? {} : { out }) }, tools)
  const fn = program.functions.main
  const root = fn.out
  const labels = steps.map((s) => s[0])
  const names = new Set([...params, ...labels])
  let seq = 0,
    audit = 'observations'
  while (names.has(audit)) audit = 'observations' + seq++
  // Execute every step once, including unused branches. Validate the entire
  // record before exposing any candidate from it to the discovery pass.
  fn.nodes.push([audit, 'array', ...labels])
  fn.out = audit
  const results = await runProgram(program, args, { budget: 20000 })
  const values = new Map(
    [...params, ...labels].map((k, i) => [k, i < params.length ? args[i] : results[i - params.length]]),
  )
  check(
    equal(values.get(root), row.expect) && (observed === undefined || equal(results, observed)),
    'COUNTEREXAMPLE',
    'Trace observations failed replay',
  )
  const nodes = new Map(steps.map(([name, op, ...refs]) => [name, { op, refs }]))
  const active = new Set([root])
  for (const name of active) for (const dep of nodes.get(name).refs) if (nodes.has(dep)) active.add(dep)
  const keys = new Map([...values].map(([k, v]) => [k, inputKey(v)]))
  // Only an externally observed register can be the target of a lesson.
  return { nodes, values, keys, roots: observed === undefined ? [root] : active }
}

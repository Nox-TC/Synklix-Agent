import { check } from '../core.js'
import { runProgram } from '../program/core.js'
import { history, fitCommands, sequence } from './align.js'
import { fitPrefix } from './spans.js'

// Specialize the learned index program to the query shape. Keep literal
// tokens outside the executable graph and share repeated reads.
function lower(order) {
  const nodes = [],
    refs = new Map(),
    parts = []
  function emit(op, ...args) {
    const name = 'r' + nodes.length
    nodes.push([name, op, ...args])
    return name
  }
  for (let i = 0; i < order.length; i += 128) {
    const args = order.slice(i, i + 128).map((k) => {
      if (!refs.has(k)) refs.set(k, emit('get', 'items', emit('const', k)))
      return refs.get(k)
    })
    parts.push(emit('array', ...args))
  }
  if (nodes.length + parts.length > 512) return null
  while (parts.length > 1) {
    const pair = parts.splice(0, parts.length)
    for (let i = 0; i < pair.length; i += 2)
      parts.push(i + 1 < pair.length ? emit('concat', pair[i], pair[i + 1]) : pair[i])
  }
  const out = parts[0] ?? emit('array')
  return { version: 3, entry: 'main', functions: { main: { params: ['items'], nodes, out } } }
}

export function learnComposition(rows, { syntax = 'commands', delimiter = ',' } = {}) {
  check(['commands', 'prefix'].includes(syntax), 'COMPOSITION', 'Unknown syntax')
  const records = history(rows)
  const { infer, stats } = syntax === 'commands' ? fitCommands(records) : fitPrefix(records, delimiter)
  function plan(input) {
    const x = infer(sequence(input))
    if (!x) return { status: 'escalate', code: 'NO_RULE' }
    const program = lower(x.order)
    if (!program) return { status: 'escalate', code: 'LIMIT' }
    return { status: 'planned', program, args: [x.values], components: x.components }
  }
  async function run(input) {
    const p = plan(input)
    if (!p.program) return p
    const output = await runProgram(p.program, p.args)
    return { status: 'completed', output, components: p.components, verified: false }
  }
  return { run, plan, stats: () => ({ ...stats, records: records.size, syntax }) }
}

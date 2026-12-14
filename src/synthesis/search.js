import { arity, calculate, plan } from '../core.js'

const symmetric = new Set(['add', 'mul', 'min', 'max'])

// Ask the core type checker once per signature, including incompatible ones.
function typeLookup() {
  const cache = new Map()
  return (op, args) => {
    const key = [op, ...args.map((a) => a.unit)].join('/')
    if (!cache.has(key)) {
      const nodes = args.map(({ unit }, i) => ({
        id: 'x' + i,
        label: 'x',
        op: 'input',
        args: [],
        unit,
        value: 1,
      }))
      nodes.push({ id: 'y', label: 'y', op, args: nodes.map((n) => n.id) })
      try {
        cache.set(key, plan({ name: 'Signature', nodes, ops: [], out: 'y' }).unit.get('y'))
      } catch (e) {
        if (e.code !== 'UNIT') throw e
        cache.set(key, null)
      }
    }
    return cache.get(key)
  }
}

// Enumerate ordered argument trees with exactly the remaining instruction count.
function* tuples(layers, remaining, count, prefix = []) {
  for (let size = count === 1 ? remaining : 0; size <= remaining; size++) {
    for (const child of layers[size]) {
      const args = [...prefix, child]
      if (count === 1) yield args
      else yield* tuples(layers, remaining - size, count - 1, args)
    }
  }
}

export function agrees(a, b, tolerance) {
  return tolerance === 0 ? Object.is(a, b) : Math.abs(a - b) <= tolerance
}

function matches(tree, spec) {
  return (
    tree.unit === spec.unit &&
    tree.mask === (1 << spec.sources.length) - 1 &&
    tree.values.every(
      (v, i) =>
        (spec.lo == null || v >= spec.lo) &&
        (spec.hi == null || v <= spec.hi) &&
        agrees(v, spec.examples[i].output, spec.tolerance),
    )
  )
}

export function search(spec, params, rows) {
  const infer = typeLookup()
  const layers = [
    params.map((unit, index) => ({
      index,
      unit,
      mask: 1 << index,
      serial: index,
      values: rows.map((row) => row[index]),
    })),
  ]
  const stats = { attempts: 0, evaluated: 0, cost: 0 }
  for (let cost = 1; cost <= spec.maxOps; cost++) {
    stats.cost = cost
    const next = []
    let winner
    for (const op of spec.operators) {
      const d = { body: [[op, ...Array.from({ length: arity(op) }, (_, i) => i)]] }
      for (const args of tuples(layers, cost - 1, arity(op))) {
        if (stats.attempts === spec.budget) return { status: 'limit', stats }
        stats.attempts++
        if (symmetric.has(op) && args[0].serial > args[1].serial) continue
        // Reversing subtraction only changes the sign, which abs removes.
        if (op === 'abs' && args[0].op === 'sub' && args[0].args[0].serial > args[0].args[1].serial) continue
        const unit = infer(op, args)
        if (!unit) continue
        stats.evaluated++
        const values = rows.map((_, i) => calculate({ d, args: args.map((a) => a.values[i]), wasm: false }))
        if (!values.every(Number.isFinite)) continue
        const mask = args.reduce((m, a) => m | a.mask, 0)
        const tree = { op, args, unit, mask, serial: params.length + stats.attempts, values }
        // Equal training vectors can still represent different functions. Keep both.
        if (matches(tree, spec)) {
          if (winner)
            return {
              status: 'ambiguous',
              stats,
              alternatives: [winner, tree].map(describe),
              ties: [winner, tree],
            }
          winner = tree
        }
        if (!winner && cost < spec.maxOps) next.push(tree)
      }
    }
    if (winner) return { status: 'candidate', stats, winner }
    layers.push(next)
  }
  return { status: 'unsolved', stats }
}

function describe(tree) {
  return tree.op ? tree.op + '(' + tree.args.map(describe).join(',') + ')' : '$' + tree.index
}

// Postorder traversal preserves argument order and emits only backward references.
export function lower(tree, params) {
  const body = []
  function emit(node) {
    if (!node.op) return node.index
    const args = node.args.map(emit)
    body.push([node.op, ...args])
    return params.length + body.length - 1
  }
  emit(tree)
  return body
}

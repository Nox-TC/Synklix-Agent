import { check } from '../core.js'
import { digest } from '../autonomy/proofs.js'

const symmetric = new Set(['mul', 'add', 'min', 'max'])

// Enumerate connected, single-result slices by cutting incoming edges.
// Unlike a sliding window this works across interleaved calls and can take
// the result of an unrelated prefix as an external argument.
export function* slices({ nodes, roots }, minSteps, maxSteps, budget) {
  for (const root of roots) {
    const queue = [new Set([root])]
    const seen = new Set()
    for (const selected of queue) {
      check(++budget.visited <= 16384, 'LIMIT', 'Discovery search budget exceeded')
      if (selected.size >= minSteps) yield canonical(nodes, root, selected)
      if (selected.size === maxSteps) continue
      const boundary = new Set()
      for (const name of selected)
        for (const arg of nodes.get(name).refs) if (nodes.has(arg) && !selected.has(arg)) boundary.add(arg)
      for (const arg of boundary) {
        const key = [...selected, arg].sort().join(',')
        if (seen.has(key)) continue
        seen.add(key)
        check(queue.length < 1024, 'LIMIT', 'Too many slices at one output')
        queue.push(new Set([...selected, arg]))
      }
    }
  }
}

function canonical(nodes, root, selected) {
  const ranks = new Map()
  function order(name) {
    if (!selected.has(name)) return ''
    if (!ranks.has(name)) {
      const { op, refs } = nodes.get(name)
      const children = refs.map(order)
      if (symmetric.has(op)) children.sort()
      ranks.set(name, digest([op, children]))
    }
    return ranks.get(name)
  }
  const slots = new Map(),
    inputs = [],
    code = []
  function emit(name) {
    if (slots.has(name)) return slots.get(name)
    if (!selected.has(name)) slots.set(name, -inputs.push(name))
    else {
      const { op, refs } = nodes.get(name)
      let args = refs
      if (symmetric.has(op)) {
        const [a, b] = refs,
          left = order(a),
          right = order(b)
        if (left > right || (left === right && a > b)) args = [b, a]
      }
      const indexes = args.map(emit)
      slots.set(name, code.push([op, ...indexes]) - 1)
    }
    return slots.get(name)
  }
  emit(root)
  return { root, selected, inputs, code, key: digest(code) }
}

// Preserve field names only if the binding is stable across observations.
// Repeated uses of the same input or intermediate share a single slot.
export function template(group) {
  const { rows, code, key } = group
  const taken = new Set()
  let seq = 0
  function fresh(prefix) {
    let name
    do {
      name = prefix + seq++
    } while (taken.has(name))
    taken.add(name)
    return name
  }
  const params = rows[0].inputs.map((name, i) => (rows.every((r) => r.inputs[i] === name) ? name : null))
  for (const name of params) if (name) taken.add(name)
  const goal = rows.every((r) => r.root === rows[0].root) ? rows[0].root : 'skill_' + key.slice(0, 16)
  taken.add(goal)
  for (let i = 0; i < params.length; i++) if (!params[i]) params[i] = fresh('input')
  const steps = []
  for (const [op, ...refs] of code)
    steps.push([fresh('step'), op, ...refs.map((i) => (i < 0 ? params[-i - 1] : steps[i][0]))])
  return { params, steps, goal }
}

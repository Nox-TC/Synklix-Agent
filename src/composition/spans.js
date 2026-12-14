import { check } from '../core.js'

// General slice-and-concatenate grammar. An atom selects an argument, a
// boundary pair, and a direction. Fit programs on isolated past calls.
function atoms(n) {
  const all = []
  for (let arg = 0; arg < n; arg++)
    for (const [start, stop] of [
      [0, null],
      [0, 1],
      [-1, null],
      [1, null],
      [0, -1],
      [1, -1],
    ])
      for (const reverse of [false, true]) all.push({ arg, start, stop, reverse })
  return all
}
function take(args, { arg, start, stop, reverse }) {
  const s = args[arg].slice(start, stop ?? undefined)
  return reverse ? s.reverse() : s
}
function synthesize(rows, n) {
  const options = atoms(n)
  const examples = rows.map(({ args, output }) => ({ output, pieces: options.map((a) => take(args, a)) }))
  let frontier = [{ offsets: rows.map(() => 0), code: [] }]
  for (let depth = 1; depth <= 3; depth++) {
    const next = []
    for (const { offsets, code } of frontier)
      for (const [index, atom] of options.entries()) {
        const end = []
        let finished = true
        for (const [i, { output, pieces }] of examples.entries()) {
          const slice = pieces[index],
            k = offsets[i]
          if (k + slice.length > output.length || !slice.every((x, j) => x === output[k + j])) break
          end.push(k + slice.length)
          if (end[i] !== output.length) finished = false
        }
        if (end.length !== rows.length) continue
        const plan = code.concat(atom)
        if (finished) return plan
        if (depth < 3) next.push({ offsets: end, code: plan })
      }
    frontier = next
  }
  return null
}
export function fitPrefix(records, delimiter) {
  check(
    typeof delimiter === 'string' && delimiter.length > 0,
    'COMPOSITION',
    'Expected an argument separator',
  )
  const ops = new Set()
  for (const { input } of records.values()) ops.add(input[0])
  const groups = new Map()
  for (const { input, output } of records.values()) {
    const [name, ...rest] = input
    if (rest.some((t) => ops.has(t))) continue
    const args = [[]]
    for (const t of rest) {
      if (t === delimiter) args.push([])
      else args.at(-1).push(t)
    }
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push({ args, output })
  }
  const skills = new Map()
  for (const [name, rows] of groups) {
    const n = rows[0].args.length
    if (
      rows.length < 2 ||
      n > 2 ||
      rows.some((r) => r.args.length !== n || r.args.some((a) => a.length === 0))
    )
      continue
    const code = synthesize(rows, n)
    if (code) skills.set(name, { n, code })
  }
  function infer(input) {
    let pos = 0,
      components = 0,
      work = 0
    const values = []
    function parse(depth) {
      if (depth > 64 || pos >= input.length) return null
      const t = input[pos]
      if (!ops.has(t)) {
        const indices = []
        while (pos < input.length && input[pos] !== delimiter) {
          if (ops.has(input[pos])) return null
          indices.push(values.length)
          values.push(input[pos++])
        }
        return indices.length ? indices : null
      }
      const fn = skills.get(t)
      if (!fn) return null
      pos++
      components++
      const args = []
      for (let j = 0; j < fn.n; j++) {
        if (j && input[pos++] !== delimiter) return null
        const a = parse(depth + 1)
        if (!a) return null
        args.push(a)
      }
      const order = fn.code.flatMap((atom) => take(args, atom))
      work += order.length
      return order.length <= 8192 && work <= 65536 ? order : null
    }
    const order = parse(0)
    return order && order.length <= 8192 && pos === input.length && components
      ? { values, order, components }
      : null
  }
  return {
    infer,
    stats: {
      operators: ops.size,
      learned: skills.size,
      isolated: [...groups.values()].reduce((s, r) => s + r.length, 0),
    },
  }
}

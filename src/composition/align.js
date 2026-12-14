import { check } from '../core.js'

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])
const key = (xs) => xs.join(' ')
const token = (s) => typeof s === 'string' && s.length > 0 && s.length <= 128 && !/\s/.test(s)
export function sequence(xs, max = 512) {
  check(
    Array.isArray(xs) && xs.length > 0 && xs.length <= max && xs.every(token),
    'COMPOSITION',
    'Expected a bounded token sequence',
  )
  return xs
}
export function history(rows) {
  check(
    Array.isArray(rows) && rows.length > 0 && rows.length <= 100000,
    'COMPOSITION',
    'Expected a bounded history',
  )
  const seen = new Map()
  for (const { input, output } of rows) {
    const k = key(sequence(input))
    sequence(output, 8192)
    const prev = seen.get(k)
    check(!prev || same(prev.output, output), 'CONFLICT', 'Inconsistent historical results')
    if (!prev) seen.set(k, { input: input.slice(), output: output.slice() })
  }
  return seen
}

// Infer a separator only from commands whose two sides were also observed.
// All informative occurrences must agree on order.
function separators(records) {
  const candidates = new Map()
  for (const { input, output } of records.values()) {
    for (let i = 1; i < input.length - 1; i++) {
      const a = records.get(key(input.slice(0, i))),
        b = records.get(key(input.slice(i + 1)))
      if (!a || !b) continue
      const word = input[i]
      const count = candidates.get(word) ?? [0, 0, 0]
      const forward = same(output, a.output.concat(b.output)),
        back = same(output, b.output.concat(a.output))
      if (!forward && !back) count[2]++
      else if (forward !== back) count[Number(back)]++
      candidates.set(word, count)
    }
  }
  const joins = new Map()
  for (const [w, [forward, back, bad]] of candidates) {
    if (!bad && Math.max(forward, back) >= 2 && Math.min(forward, back) === 0) joins.set(w, back > 0)
  }
  return joins
}

// Match words and actions by incidence across isolated historical phrases.
// The output ordering and multiplicity form a reusable slot wiring.
export function fitCommands(records) {
  const joins = separators(records)
  const phrases = [...records.values()].filter((r) => !r.input.some((w) => joins.has(w)))
  const words = new Map(),
    actions = new Map()
  function add(map, t, i) {
    if (!map.has(t)) map.set(t, [])
    map.get(t).push(i)
  }
  phrases.forEach(({ input, output }, i) => {
    for (const w of new Set(input)) add(words, w, i)
    for (const a of new Set(output)) add(actions, a, i)
  })
  const aligned = new Map()
  const bySignature = new Map()
  for (const [w, ids] of words) {
    const k = key(ids)
    bySignature.set(k, bySignature.has(k) ? null : w)
  }
  for (const [action, ids] of actions) {
    const w = bySignature.get(key(ids))
    if (w) aligned.set(w, aligned.has(w) ? null : action)
  }
  function slots(input) {
    const values = []
    const pattern = input.map((w) => {
      const a = aligned.get(w)
      if (!a) return w
      values.push(a)
      return null
    })
    return { pattern: JSON.stringify(pattern), values }
  }
  const rules = new Map(),
    repeat = new Map()
  for (const { input, output } of phrases) {
    const { pattern, values } = slots(input)
    if (values.length && new Set(values).size === values.length) {
      const indices = output.map((a) => values.indexOf(a))
      if (!indices.includes(-1)) {
        const old = rules.get(pattern)
        rules.set(pattern, old === undefined || (old && same(old, indices)) ? indices : null)
      }
    }
    if (input.length < 2) continue
    const base = records.get(key(input.slice(0, -1)))
    if (!base) continue
    const m = output.length / base.output.length
    const w = input.at(-1),
      state = repeat.get(w) ?? { n: m, count: 0 }
    if (
      !Number.isInteger(m) ||
      m < 2 ||
      m > 16 ||
      m !== state.n ||
      !output.every((v, i) => v === base.output[i % base.output.length])
    )
      state.n = 0
    state.count++
    repeat.set(w, state)
  }
  function clause(input) {
    const { pattern, values } = slots(input)
    const indices = rules.get(pattern)
    const options = []
    const known = records.get(key(input))
    if (known) options.push(known.output)
    if (indices) options.push(indices.map((i) => values[i]))
    const r = repeat.get(input.at(-1))
    if (r?.count >= 2 && r.n && input.length > 1) {
      const base = clause(input.slice(0, -1))
      if (base && base.length * r.n <= 512) options.push(Array(r.n).fill(base).flat())
    }
    return options.length && options.every((opt) => same(opt, options[0])) ? options[0] : null
  }
  function infer(input) {
    const parts = [],
      operators = []
    let start = 0
    for (let i = 0; i <= input.length; i++) {
      if (i !== input.length && !joins.has(input[i])) continue
      if (start === i) return null
      const result = clause(input.slice(start, i))
      if (!result) return null
      parts.push(result)
      if (i < input.length) operators.push(joins.get(input[i]))
      start = i + 1
    }
    // With conflicting join orders no precedence has been learned.
    if (new Set(operators).size > 1) return null
    if (operators[0]) parts.reverse()
    if (parts.reduce((n, x) => n + x.length, 0) > 512) return null
    const values = [],
      order = []
    for (const part of parts)
      for (const item of part) {
        if (!values.includes(item)) values.push(item)
        order.push(values.indexOf(item))
      }
    return { values, order, components: parts.length }
  }
  return {
    infer,
    stats: {
      phrases: phrases.length,
      alignments: [...aligned.values()].filter(Boolean).length,
      joins: joins.size,
      templates: [...rules.values()].filter(Boolean).length,
    },
  }
}

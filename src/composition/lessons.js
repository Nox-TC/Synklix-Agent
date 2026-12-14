import { check } from '../core.js'
import { sequence } from './align.js'

// Read unlabeled inputs only. Prefer short declarations before combinations.
// For prefix expressions, cover each head and several argument lengths.
export function chooseLessons(inputs, limit = 100, { syntax = 'commands', delimiter = ',' } = {}) {
  check(
    Array.isArray(inputs) &&
      inputs.length <= 100000 &&
      Number.isSafeInteger(limit) &&
      limit > 0 &&
      limit <= 100000 &&
      ['commands', 'prefix'].includes(syntax),
    'COMPOSITION',
    'Invalid lesson budget or syntax',
  )
  const unique = new Map()
  for (const [i, tokens] of inputs.entries()) {
    const key = sequence(tokens).join(' ')
    if (!unique.has(key)) unique.set(key, i)
  }
  const ids = [...unique.values()]
  if (syntax === 'commands') return ids.sort((a, b) => inputs[a].length - inputs[b].length).slice(0, limit)
  const operators = new Set(ids.map((i) => inputs[i][0]))
  const buckets = new Map()
  for (const id of ids) {
    const [op, ...terms] = inputs[id]
    if (!buckets.has(op)) buckets.set(op, [])
    const data = terms.filter((t) => t !== delimiter)
    const complexity = data.filter((w) => operators.has(w)).length
    const collisions = data.length - new Set(data).size
    const shape = terms.map((w) => (w === delimiter ? w : '_')).join('')
    buckets
      .get(op)
      .push({ id, shape, score: complexity * 1000 + collisions * 10 + Math.abs(data.length - 4) })
  }
  for (const rows of buckets.values()) {
    const shapes = new Map()
    rows.sort((a, b) => a.score - b.score)
    for (const item of rows) {
      item.score += 100 * (shapes.get(item.shape) ?? 0)
      shapes.set(item.shape, (shapes.get(item.shape) ?? 0) + 1)
    }
    rows.sort((a, b) => a.score - b.score)
  }
  const selected = []
  let active = [...buckets.values()]
  for (let i = 0; active.length; i++) {
    const keep = []
    for (const rows of active) {
      if (selected.length === limit) return selected
      selected.push(rows[i].id)
      if (rows.length > i + 1) keep.push(rows)
    }
    active = keep
  }
  return selected
}

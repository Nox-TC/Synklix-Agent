import { createHash } from 'node:crypto'
import { check } from '../core.js'
import { trainRouter } from '../agentkit/classifier.js'

const fold = (text) => createHash('sha256').update(text.trim().toLowerCase()).digest().readUInt32LE() % 5
const valid = (value) => check(value, 'INPUT', 'Invalid routing policy or review')
const count = (n) => Number.isSafeInteger(n) && n >= 0

// The original classifier exposes scores without its internal held-out rows.
// Use a separate outer split. Discard its global cutoff on every fit.
export function trainAdaptiveRouter(rows, { precision = 0.95, minSupport = 30, byLabel = {} } = {}) {
  const model = trainRouter(rows, { precision, minSupport })
  const labels = [...new Set(rows.map((r) => r.label))].sort()
  valid(byLabel && typeof byLabel === 'object' && !Array.isArray(byLabel))
  valid(Object.keys(byLabel).every((label) => labels.includes(label)))
  const buckets = new Map()
  for (const label of labels) {
    const policy = Object.hasOwn(byLabel, label) ? byLabel[label] : {}
    valid(policy && typeof policy === 'object' && !Array.isArray(policy))
    const { precision: floor = precision, minSupport: min = minSupport, errorCost = 0, callCost = 0 } = policy
    valid(Number.isFinite(floor) && floor > 0 && floor <= 1 && count(min) && min > 0)
    valid(count(errorCost) && count(callCost))
    buckets.set(label, { floor, min, errorCost, callCost, held: [], reviews: [] })
  }
  const split = rows.map(({ text }) => fold(text))
  for (let k = 0; k < 5; k++) {
    if (!split.includes(k)) continue
    const training = rows.filter((_, i) => split[i] !== k)
    valid(training.length >= 10 && new Set(training.map((r) => r.label)).size === labels.length)
    const outer = trainRouter(training)
    for (const [i, row] of rows.entries()) {
      if (split[i] !== k) continue
      const { label, margin } = outer.decide(row.text)
      buckets.get(label).held.push({ margin, correct: label === row.label })
    }
  }

  // Review outcomes may veto or restore a training-qualified cutoff. They
  // cannot qualify a cutoff that lacked training support or precision.
  function calibrate(b) {
    const { held, reviews, floor, min, errorCost, callCost } = b
    let best = { threshold: null, support: 0, observed: null }
    let correct = 0
    for (const [i, item] of held.entries()) {
      const n = i + 1
      correct += Number(item.correct)
      if (n < min || item.margin <= 0 || held[n]?.margin === item.margin || correct / n < floor) continue
      if ((n - correct) * errorCost > n * callCost) continue
      const matched = reviews.filter((r) => r.margin >= item.margin)
      const total = n + matched.length
      const hits = correct + matched.filter((r) => r.correct).length
      if (hits / total < floor || (total - hits) * errorCost > total * callCost) continue
      best = { threshold: item.margin, support: n, observed: correct / n }
    }
    b.gate = best
  }
  for (const b of buckets.values()) {
    b.held.sort((a, b) => b.margin - a.margin)
    calibrate(b)
  }
  function decide(text) {
    const { label, margin } = model.decide(text)
    const { threshold } = buckets.get(label).gate
    return { label, margin, route: threshold !== null && margin >= threshold ? 'local' : 'cheap' }
  }
  const reviewed = new Set()
  function feedback({ id, text, label } = {}) {
    valid(typeof id === 'string' && id.trim() && id.length <= 256 && buckets.has(label))
    check(!reviewed.has(id), 'CONFLICT', 'Review already recorded')
    check(reviewed.size < 10000, 'LIMIT', 'Refit the router')
    const prediction = decide(text)
    const b = buckets.get(prediction.label)
    b.reviews.push({ margin: prediction.margin, correct: prediction.label === label })
    if (b.reviews.length > 64) b.reviews.shift()
    reviewed.add(id)
    calibrate(b)
    return { label: prediction.label, ...b.gate }
  }
  function stats() {
    const classes = Object.fromEntries([...buckets].map(([label, b]) => [label, {
      precision: b.floor, minSupport: b.min, errorCost: b.errorCost, callCost: b.callCost,
      predictions: b.held.length, reviews: b.reviews.length, ...b.gate,
    }]))
    return { examples: rows.length, folds: 5, classes }
  }
  return { decide, feedback, stats }
}

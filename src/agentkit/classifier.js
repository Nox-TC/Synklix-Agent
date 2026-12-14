import { check } from '../core.js'
import { createHash } from 'node:crypto'

function features(text) {
  check(
    typeof text === 'string' && text.trim() && text.length <= 4096,
    'INPUT',
    'Expected a short description',
  )
  const terms = new Map()
  const add = (k, w = 1) => terms.set(k, (terms.get(k) ?? 0) + w)
  const words =
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}_]+|[?!]/gu) ?? []
  for (const [i, t] of words.entries()) {
    add('w' + t, 2.4)
    if (i < 2) add(i + ':' + t, 1.8)
    if (i) add('b' + words[i - 1] + ' ' + t, 1)
    const word = ' ' + t + ' '
    for (let n = 3; n <= 5; n++) for (let j = 0; j <= word.length - n; j++) add('c' + word.slice(j, j + n))
  }
  return terms
}
function train(examples, labels) {
  const index = new Map()
  for (const { terms } of examples)
    for (const token of terms.keys()) {
      if (!index.has(token)) index.set(token, { i: index.size, n: 0 })
      index.get(token).n++
    }
  const encode = (terms) => {
    const row = []
    let length = 0
    for (const [token, x] of terms) {
      const f = index.get(token)
      if (!f) continue
      const v = Math.sqrt(x) * (1 + Math.log((1 + examples.length) / (1 + f.n))) ** 0.35
      row.push([f.i, v])
      length += v * v
    }
    for (const pair of row) pair[1] /= Math.sqrt(length)
    return row
  }
  const data = examples.map(({ terms, label }) => ({ row: encode(terms), y: labels.indexOf(label) }))
  const weights = labels.map(() => new Float64Array(index.size))
  const evaluate = (row) =>
    weights.map((w) => {
      let s = 0
      for (const [i, v] of row) s += w[i] * v
      return s
    })
  let state = 7119
  for (let epoch = 0; epoch < 7; epoch++) {
    for (let i = data.length - 1; i > 0; i--) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      const j = state % (i + 1)
      ;[data[i], data[j]] = [data[j], data[i]]
    }
    for (const { row, y } of data) {
      const scores = evaluate(row)
      const z = scores.reduce((best, s, i) => (i !== y && (best === y || s > scores[best]) ? i : best), 0)
      const step = Math.min(0.5, (1 - scores[y] + scores[z]) / 2)
      if (step > 0)
        for (const [i, v] of row) {
          weights[y][i] += step * v
          weights[z][i] -= step * v
        }
    }
  }
  return (terms) => {
    const row = encode(terms),
      scores = evaluate(row)
    const order = scores.map((s, i) => i).sort((a, b) => scores[b] - scores[a])
    return { label: labels[order[0]], margin: scores[order[0]] - scores[order[1]] }
  }
}

// Learn the cost/quality boundary using out-of-fold predictions only.
// A margin is a relative score. The observed precision is not a guarantee.
export function trainRouter(rows, { precision = 0.95, minSupport = 60 } = {}) {
  check(
    Array.isArray(rows) &&
      rows.length >= 10 &&
      rows.length <= 10000 &&
      Number.isFinite(precision) &&
      precision > 0 &&
      precision <= 1 &&
      Number.isInteger(minSupport) &&
      minSupport > 0,
    'INPUT',
    'Invalid calibration request',
  )
  check(
    rows.every(
      (r) =>
        typeof r?.label === 'string' &&
        r.label.length > 0 &&
        r.label.length <= 64 &&
        typeof r.text === 'string',
    ) && rows.reduce((n, r) => n + r.text.length, 0) <= 1000000,
    'INPUT',
    'Invalid training history',
  )
  const labels = [...new Set(rows.map((r) => r.label))].sort()
  check(labels.length >= 2 && labels.length <= 16, 'INPUT', 'Expected 2 to 16 labels')
  const data = rows.map(({ text, label }) => ({
    terms: features(text),
    label,
    fold: createHash('sha256').update(text.trim().toLowerCase()).digest().readUInt32LE() % 5,
  }))
  const held = []
  for (let fold = 0; fold < 5; fold++) {
    const fit = train(
      data.filter((r) => r.fold !== fold),
      labels,
    )
    for (const r of data)
      if (r.fold === fold) {
        const pred = fit(r.terms)
        held.push({ margin: pred.margin, correct: pred.label === r.label })
      }
  }
  held.sort((a, b) => b.margin - a.margin)
  let n = 0,
    threshold = null,
    support = 0,
    observed = null
  for (let i = 0; i < held.length; i++) {
    n += Number(held[i].correct)
    if (
      i + 1 >= minSupport &&
      held[i].margin > 0 &&
      held[i].margin !== held[i + 1]?.margin &&
      n / (i + 1) >= precision
    ) {
      threshold = held[i].margin
      support = i + 1
      observed = n / support
    }
  }
  const predict = train(data, labels)
  return {
    stats: () => ({ threshold, support, observed, precision, examples: data.length }),
    decide(text) {
      const prediction = predict(features(text))
      return {
        ...prediction,
        route: threshold !== null && prediction.margin >= threshold ? 'local' : 'model',
      }
    },
  }
}

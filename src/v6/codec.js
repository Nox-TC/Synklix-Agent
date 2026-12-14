import { createRequire } from 'node:module'
import { isDeepStrictEqual as same } from 'node:util'
import { check } from '../core.js'
import { bounded } from '../program/core.js'
const require = createRequire(import.meta.url)
const json = (x) => JSON.stringify(x, (_, v) => (Object.is(v, -0) ? JSON.rawJSON('-0') : v))
const codecs = new Map()
export function meter(encoding = 'o200k_base') {
  if (typeof encoding === 'function')
    return (text) => {
      const n = encoding(text)
      check(Number.isSafeInteger(n) && n >= 0, 'BUDGET', 'Bad token count')
      return n
    }
  check(['o200k_base', 'cl100k_base', 'p50k_base'].includes(encoding), 'BUDGET', 'Unsupported tokenizer')
  if (!codecs.has(encoding)) codecs.set(encoding, require('js-tiktoken').getEncoding(encoding))
  return (s) => codecs.get(encoding).encode(s, [], []).length
}
function validate(rows) {
  bounded(rows)
  check(
    Array.isArray(rows) &&
      rows.length > 0 &&
      rows.length <= 4096 &&
      Array.isArray(rows[0]) &&
      rows[0].length > 0 &&
      rows[0].length <= 32 &&
      rows.every((r) => Array.isArray(r) && r.length === rows[0].length && r.every(Number.isFinite)),
    'FRAME',
    'Expected rectangular finite numeric rows',
  )
}
function segments(xs) {
  const chunks = []
  for (let i = 0; i < xs.length;) {
    const step = xs[i + 1] - xs[i]
    let j = i + 1
    if (Number.isFinite(step)) while (j < xs.length && Object.is(xs[j], xs[i] + (j - i) * step)) j++
    if (j - i >= 4) {
      chunks.push([xs[i], step, j - i])
      i = j
    } else chunks.push(xs[i++])
  }
  return chunks
}
export function unpackRows(text) {
  check(typeof text === 'string' && text.length <= 1048576, 'FRAME', 'Bad row packet')
  let data
  try {
    data = JSON.parse(text.slice(1))
  } catch {
    check(false, 'FRAME', 'Invalid row packet')
  }
  if (text[0] === 'R') {
    validate(data)
    return data
  }
  check(
    text[0] === 'C' && Array.isArray(data) && data.length > 0 && data.length <= 32,
    'FRAME',
    'Unknown packet',
  )
  const columns = data.map((items) => {
    check(Array.isArray(items) && items.length <= 4096, 'FRAME', 'Bad column')
    const a = []
    for (const item of items) {
      if (Array.isArray(item)) {
        const [x, step, n] = item
        check(
          item.length === 3 &&
            Number.isFinite(x) &&
            Number.isFinite(step) &&
            Number.isInteger(n) &&
            n >= 4 &&
            a.length + n <= 4096,
          'FRAME',
          'Invalid series',
        )
        for (let i = 0; i < n; i++) a.push(i === 0 ? x : x + i * step)
      } else {
        check(Number.isFinite(item) && a.length < 4096, 'FRAME', 'Invalid number')
        a.push(item)
      }
    }
    return a
  })
  check(
    columns.every((a) => a.length === columns[0].length),
    'FRAME',
    'Mismatched columns',
  )
  const rows = columns[0].map((_, i) => columns.map((c) => c[i]))
  validate(rows)
  return rows
}
export function compressRows(rows, { encoding, maxTokens = Infinity } = {}) {
  validate(rows)
  const cost = meter(encoding)
  const raw = 'R' + json(rows)
  const columns = 'C' + json(rows[0].map((_, i) => segments(rows.map((r) => r[i]))))
  const before = cost(raw),
    candidate = cost(columns)
  const text = candidate < before ? columns : raw
  check(Math.min(before, candidate) <= maxTokens, 'BUDGET', 'Token budget exceeded')
  check(same(unpackRows(text), rows), 'PARITY', 'Round trip mismatch')
  return { text, mode: text[0], tokens: Math.min(before, candidate), raw: before }
}

// A batch is explicit, never inferred from one mutation. Every revision is
// checked and committed separately. A stopped stream reports the exact prefix.
export async function exchangeRows(session, text, { encoding = 'o200k_base' } = {}) {
  const m = typeof text === 'string' && /^:([0-9]+)\.(0|[1-9]\d*) ([RC][^\n\r]+)$/.exec(text)
  check(m && text.length <= 1048700, 'FRAME', 'Expected :slot.base followed by a row frame')
  const key = Number(m[1]),
    base = Number(m[2]),
    rows = unpackRows(m[3])
  check(
    Number.isSafeInteger(key) && key < 64 && Number.isSafeInteger(base + rows.length),
    'FRAME',
    'Invalid session header',
  )
  const count = meter(encoding)
  const output = []
  for (const [i, row] of rows.entries()) {
    let r
    try {
      r = await session.call(key, base + i, row)
    } catch (error) {
      r = { status: 'rejected', code: error.code ?? 'REQUEST' }
    }
    if (r.status !== 'applied') return json({ values: output, completed: i, stop: r })
    output.push([r.value])
  }
  return '+' + (base + rows.length) + ' ' + compressRows(output, { encoding: count }).text
}

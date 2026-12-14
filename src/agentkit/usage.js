import { check } from '../core.js'
import { createHash } from 'node:crypto'
import { meter } from '../v6/codec.js'
const valid = (x) =>
  check(
    x,
    'USAGE',
    'Expected provider counters, nonnegative per-million USD prices and an explicit success flag',
  )
const count = (n) => Number.isSafeInteger(n) && n >= 0
export function priceUsage(usage, rates) {
  valid(usage && rates)
  const { prompt_tokens: input, completion_tokens: output, prompt_cache_hit_tokens: cached = 0 } = usage
  valid([input, output, cached].every(count) && cached <= input && count(input + output))
  valid(usage.total_tokens === undefined || usage.total_tokens === input + output)
  valid(usage.prompt_cache_miss_tokens === undefined || usage.prompt_cache_miss_tokens === input - cached)
  const { hit = rates.input, output: generated, input: miss } = rates
  valid([hit, generated, miss].every((n) => Number.isFinite(n) && n >= 0))
  const nanoUSD = Math.round((cached * hit + (input - cached) * miss + output * generated) * 1000)
  valid(count(nanoUSD))
  return { input, output, cached, tokens: input + output, nanoUSD }
}
export function createUsageMeter() {
  const receipts = new Map()
  function record({ id, success, calls = [] }) {
    valid(
      typeof id === 'string' &&
        id.length > 0 &&
        id.length <= 256 &&
        typeof success === 'boolean' &&
        Array.isArray(calls) &&
        calls.length <= 128,
    )
    const bill = { success, calls: calls.length, input: 0, output: 0, cached: 0, tokens: 0, nanoUSD: 0 }
    for (const entry of calls) {
      valid(entry)
      for (const [k, n] of Object.entries(priceUsage(entry.usage, entry.rates))) {
        bill[k] += n
        valid(count(bill[k]))
      }
    }
    if (receipts.has(id))
      check(
        JSON.stringify(receipts.get(id)) === JSON.stringify(bill),
        'CONFLICT',
        'Inconsistent task receipt',
      )
    check(receipts.size < 100000 || receipts.has(id), 'LIMIT', 'Rotate this usage window')
    receipts.set(id, bill)
    return { ...bill }
  }
  function report() {
    const stats = {
      tasks: receipts.size,
      correct: 0,
      calls: 0,
      input: 0,
      output: 0,
      cached: 0,
      tokens: 0,
      nanoUSD: 0,
    }
    for (const r of receipts.values()) {
      stats.correct += Number(r.success)
      for (const k of ['input', 'output', 'calls', 'cached', 'tokens', 'nanoUSD']) {
        stats[k] += r[k]
        valid(count(stats[k]))
      }
    }
    return {
      ...stats,
      usd: stats.nanoUSD / 1e9,
      usdPerSuccess: stats.correct ? stats.nanoUSD / 1e9 / stats.correct : null,
    }
  }
  return { record, report }
}

// IDs bind deltas to an acknowledged snapshot. Text is inert context.
const digest = (s) => createHash('sha256').update(s).digest('hex').slice(0, 20)
const json = JSON.stringify
function full(value) {
  check(
    typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value) <= 131072,
    'CONTEXT',
    'Expected up to 128 KiB of text',
  )
  return ['f', digest(value), value]
}
export function packContext(value, { previous, encoding, maxTokens = 65536 } = {}) {
  const cost = meter(encoding),
    candidates = [full(value)]
  if (previous !== undefined) {
    const [, id] = full(previous)
    const a = Array.from(previous),
      b = Array.from(value)
    let left = 0,
      right = 0
    while (left < a.length && a[left] === b[left]) left++
    while (right < Math.min(a.length, b.length) - left && a.at(-1 - right) === b.at(-1 - right)) right++
    candidates.push(['d', id, left, right, b.slice(left, b.length - right).join(''), candidates[0][1]])
  }
  const frames = candidates.map((x) => {
    const text = json(x)
    return { text, tokens: cost(text) }
  })
  const best = frames.reduce((a, b) => (a.tokens <= b.tokens ? a : b))
  check(count(maxTokens) && best.tokens <= maxTokens, 'BUDGET', 'Context exceeds the token cap')
  return { ...best, fullTokens: frames[0].tokens }
}
export function unpackContext(text, previous) {
  check(typeof text === 'string' && text.length <= 800000, 'CONTEXT', 'Bad packet')
  let frame
  try {
    frame = JSON.parse(text)
  } catch {
    check(false, 'CONTEXT', 'Bad packet')
  }
  check(Array.isArray(frame), 'CONTEXT', 'Bad packet')
  const [type, id, a, b, insert, end] = frame
  if (type === 'f' && frame.length === 3 && full(a)[1] === id) return a
  check(
    type === 'd' &&
      frame.length === 6 &&
      full(previous)[1] === id &&
      count(a) &&
      count(b) &&
      typeof insert === 'string',
    'STALE',
    'Refresh the base context',
  )
  const chars = Array.from(previous)
  check(a + b <= chars.length, 'CONTEXT', 'Invalid offsets')
  const value = chars.slice(0, a).join('') + insert + chars.slice(chars.length - b).join('')
  check(full(value)[1] === end, 'CONTEXT', 'Changed context')
  return value
}

import { check } from '../core.js'
const count = (x) => Number.isSafeInteger(x) && x >= 0
const kinds = ['lookup', 'completion', 'dependency']
const strategies = ['line', 'graph', 'chain', 'full']
const languages = ['javascript', 'typescript', 'python']
const bits = (values, x) => values.map((v) => Number(v === x))

export function vector(features, omit) {
  const { kind, strategy, tokens, fullTokens, files, language } = features ?? {}
  const method = ['lookup', 'completion', 'change'].includes(strategy) ? 'graph' : strategy
  check(
    (kinds.includes(kind) || ['patch', 'change'].includes(kind)) &&
      strategies.includes(method) &&
      count(tokens) &&
      count(fullTokens) &&
      count(files) &&
      files > 0 &&
      (language === undefined || typeof language === 'string'),
    'MODEL',
    'Invalid context features',
  )
  const size = (n, max) => Math.min(1.5, Math.log1p(n) / Math.log1p(max))
  const ratio = Math.min(1, tokens / Math.max(1, fullTokens))
  // Only pre-dispatch, numeric signals. Task, source and outcome fields are ignored.
  return [
    ...bits(kinds, omit === 'kind' ? null : kind),
    ...bits(strategies, omit === 'strategy' ? null : method),
    ...bits(languages, omit === 'language' ? null : language),
    ...(omit === 'size' ? [0, 0, 0, 0] : [size(tokens, 8192), size(fullTokens, 8192), ratio, size(files, 4)]),
  ]
}

export const inputs = 14,
  hidden = 8,
  classes = 4
export const split = (inputs + 1) * hidden
export const parameters = split + (hidden + 1) * classes

export function forward(x, w) {
  const h = new Float64Array(hidden),
    p = new Float64Array(classes)
  let i = 0
  for (let j = 0; j < hidden; j++) {
    let z = w[i++]
    for (let k = 0; k < inputs; k++) z += w[i++] * x[k]
    h[j] = Math.tanh(z)
  }
  for (let j = 0; j < classes; j++) {
    let z = w[i++]
    for (let k = 0; k < hidden; k++) z += w[i++] * h[k]
    p[j] = z
  }
  const max = Math.max(p[0], p[1], p[2], p[3])
  let sum = 0
  for (let k = 0; k < classes; k++) sum += p[k] = Math.exp(p[k] - max)
  for (let k = 0; k < classes; k++) p[k] /= sum
  return { h, p }
}

// Classes in bit order: sufficient, reread only, error only, both.
export function risks(p) {
  const reread = p[1] + p[3],
    error = p[2] + p[3]
  const insufficient = Math.max(reread, error, 1 - p[0])
  return { reread, error, insufficient, sufficiency: 1 - insufficient }
}

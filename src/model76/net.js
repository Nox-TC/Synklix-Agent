import { vector as historicVector, risks } from '../model75/net.js'

export const inputCount = 21
export const parameterCount = 3 * inputCount
const clamp = (x) => Math.min(1, Math.max(0, x))

export function featuresForModel(features, recent = true) {
  const [lookup, completion, dependency, line, graph, chain, full, javascript, typescript, python] =
    historicVector(features)
  const retained = clamp(features.tokens / Math.max(1, features.fullTokens))
  const omitted = 1 - retained
  const fullSize = clamp(Math.log1p(features.fullTokens) / Math.log1p(8192))
  const viewSize = clamp(Math.log1p(features.tokens) / Math.log1p(8192))
  return [
    1,
    lookup,
    completion,
    dependency,
    line,
    graph,
    chain,
    full,
    javascript,
    typescript,
    python,
    fullSize,
    viewSize,
    omitted,
    omitted * omitted,
    omitted * completion,
    omitted * dependency,
    Number(recent),
    recent ? omitted : 0,
    recent ? completion : 0,
    recent ? full : 0,
  ]
}

// One reference logit is fixed. The remaining logits describe the joint
// distribution over read requests and exact-answer errors.
export function probabilities(x, weights) {
  const logits = [0, 0, 0, 0]
  for (let k = 1; k < logits.length; k++) {
    for (let i = 0; i < inputCount; i++) logits[k] += x[i] * weights[(k - 1) * inputCount + i]
  }
  const max = Math.max(...logits)
  const exp = logits.map((value) => Math.exp(value - max))
  const sum = exp.reduce((a, b) => a + b, 0)
  return exp.map((value) => value / sum)
}

export function estimate(features, weights, recent) {
  return risks(probabilities(featuresForModel(features, recent), weights))
}

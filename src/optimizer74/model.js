// Inputs are available before a provider is called. No task IDs or answers.
export function features({ kind, strategy, tokens, fullTokens, files }) {
  const ratio = Math.min(1, tokens / Math.max(1, fullTokens))
  const dependency = Number(kind === 'dependency')
  const completion = Number(kind === 'completion')
  const full = Number(strategy === 'full')
  return [
    1,
    full,
    dependency,
    completion,
    Number(strategy === 'graph'),
    Number(strategy === 'chain'),
    ratio,
    Math.min(1, fullTokens / 6000),
    Math.min(1, files / 6),
    ratio * dependency,
    ratio * completion,
    full * dependency,
    full * completion,
    Number(tokens < 120 && !full),
  ]
}
export const predict = (weights, x) => 1 / (1 + Math.exp(-weights.reduce((z, w, i) => z + w * x[i], 0)))

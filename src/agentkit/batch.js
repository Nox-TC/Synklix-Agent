import { check } from '../core.js'

// Preserve row identity across selective fallback and bounded provider batches.
export function routeBatches(texts, { router, size = 8, maxBytes = 8192 } = {}) {
  check(
    Array.isArray(texts) &&
      texts.length <= 10000 &&
      Number.isSafeInteger(size) &&
      size >= 1 &&
      size <= 64 &&
      Number.isSafeInteger(maxBytes) &&
      maxBytes > 0 &&
      maxBytes <= 131072,
    'LIMIT',
    'Invalid routing batch',
  )
  const groups = [],
    local = []
  let group = [],
    bytes = 2
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i]
    check(
      typeof text === 'string' && text.isWellFormed() && text.trim() && text.length <= 4096,
      'INPUT',
      'Invalid message',
    )
    const decision = router?.decide(text)
    if (decision?.route === 'local') {
      local.push({ i, label: decision.label })
      continue
    }
    const length = Buffer.byteLength(JSON.stringify(text))
    check(length + 2 <= maxBytes, 'LIMIT', 'Single message over budget')
    if (group.length >= size || bytes + length + Number(group.length > 0) > maxBytes) {
      groups.push(group)
      group = []
      bytes = 2
    }
    bytes += length + Number(group.length > 0)
    group.push(i)
  }
  if (group.length) groups.push(group)
  return { local, groups }
}
export async function classifyBatch(texts, { provider, labels, ...options } = {}) {
  check(
    typeof provider === 'function' &&
      Array.isArray(labels) &&
      labels.length &&
      labels.every((x) => typeof x === 'string' && x.length > 0),
    'REQUEST',
    'A host provider and labels are required',
  )
  const input = structuredClone(texts)
  const { local, groups } = routeBatches(input, options)
  const results = Array(input.length).fill(null),
    usage = []
  for (const { i, label } of local) {
    check(labels.includes(label), 'INPUT', 'Unexpected label')
    results[i] = label
  }
  for (const ids of groups) {
    const res = await provider(ids.map((i) => input[i]))
    usage.push(res?.usage ?? null)
    if (
      !Array.isArray(res?.answers) ||
      res.answers.length !== ids.length ||
      !ids.every((_, j) => labels.includes(res.answers[j]))
    )
      continue
    for (const [j, i] of ids.entries()) results[i] = res.answers[j]
  }
  return { results, local: local.length, calls: groups.length, usage, verified: false }
}

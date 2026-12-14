import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { check } from '../core.js'
const valid = (x) => check(x, 'METRICS', 'Expected complete matched usage records')
const word = (x) => typeof x === 'string' && x.length > 0 && x.length <= 160 && x.isWellFormed()
const numeric = [
  'input',
  'output',
  'cached',
  'reads',
  'extra',
  'calls',
  'nominal',
  'nanoUSD',
  'time',
  'local',
  'setup',
]
export function renderCostDashboard({
  records,
  names,
  title = 'Synklix 7.4',
  subtitle = 'Paired measurements',
  labels = {},
  baseline = 'full',
  candidate = 'v74',
  ablations = {},
}) {
  valid(
    word(title) && word(subtitle) && Array.isArray(records) && records.length > 0 && records.length <= 50000,
  )
  const seen = new Set(),
    tasks = new Map()
  const arms = new Set()
  const rows = records.map((r) => {
    valid(
      r &&
        word(r.id) &&
        word(r.arm) &&
        word(r.kind) &&
        typeof r.correct === 'boolean' &&
        Object.hasOwn(names, r.arm) &&
        word(names[r.arm]),
    )
    const row = Object.fromEntries(['id', 'arm', 'kind', 'correct', ...numeric].map((k) => [k, r[k]]))
    if (word(r.language)) row.language = r.language
    if (word(r.reason)) row.reason = r.reason
    valid(
      numeric.every((k) => Number.isFinite(row[k]) && row[k] >= 0 && row[k] <= 1e12) &&
        row.cached <= row.input,
    )
    row.tokens = row.input + row.output
    const key = JSON.stringify([row.kind, row.id, row.arm])
    valid(!seen.has(key))
    seen.add(key)
    const task = JSON.stringify([row.kind, row.id])
    if (!tasks.has(task)) tasks.set(task, new Set())
    tasks.get(task).add(row.arm)
    arms.add(row.arm)
    return row
  })
  valid(baseline !== candidate && arms.size <= 32)
  for (const group of tasks.values()) valid(group.has(baseline) && group.has(candidate))
  const cleanNames = Object.fromEntries([...arms].map((k) => [k, names[k]]))
  const cleanLabels = Object.fromEntries(
    [...new Set(rows.map((r) => r.kind))].map((k) => [k, word(labels[k]) ? labels[k] : k]),
  )
  const cuts = Object.entries(ablations).map(([name, r]) => {
    valid(
      word(name) &&
        r &&
        ['changed', 'correct', 'tokens', 'extra', 'escalated'].every(
          (k) => Number.isSafeInteger(r[k]) && r[k] >= 0,
        ),
    )
    return [name, r.changed, r.correct, r.tokens, r.extra, r.escalated]
  })
  const data = JSON.stringify({
    rows,
    names: cleanNames,
    title,
    subtitle,
    labels: cleanLabels,
    baseline,
    candidate,
    cuts,
  }).replaceAll('<', '\\u003c')
  const script = readFileSync(new URL('./view.js', import.meta.url), 'utf8')
  const digest = createHash('sha256').update(script).digest('base64')
  return readFileSync(new URL('./view.html', import.meta.url), 'utf8')
    .replace('@@HASH@@', digest)
    .replace('@@SCRIPT@@', () => script)
    .replace('@@DATA@@', () => data)
}

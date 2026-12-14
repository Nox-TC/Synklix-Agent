// Shared by the Node renderer and the offline browser. Never pool different measurement modes.
const measures = ['calls', 'tools', 'input', 'output', 'cached', 'usd', 'ms']
const modes = ['live', 'replay', 'local']

function groupRows(rows) {
  const groups = new Map()
  for (const row of rows) {
    const { suite, task, agent, arm, mode } = row
    const key = JSON.stringify([mode, suite, task, agent])
    if (!groups.has(key)) groups.set(key, { suite, task, agent, mode })
    const group = groups.get(key)
    if (group[arm]) throw new TypeError('Duplicate task arm. Use a distinct task ID for each trial.')
    group[arm] = row
  }
  return [...groups.values()]
}

export function normalizeRows(records) {
  if (!Array.isArray(records) || !records.length || records.length > 100000)
    throw new TypeError('Expected 1 to 100,000 task records')
  let bytes = 0
  const encoder = new TextEncoder()
  return Array.from(records, (record, i) => {
    const invalid = key => { throw new TypeError('Invalid ' + key + ' in record ' + (i + 1)) }
    if (!record || typeof record !== 'object' || Array.isArray(record)) invalid('row')
    const row = {}
    for (const key of ['suite', 'task', 'agent', 'note']) {
      const value = record[key]
      if (key === 'note' && value === undefined) continue
      if (typeof value !== 'string' || value.length > (key === 'note' ? 2048 : 256) ||
          !value.isWellFormed() || (key !== 'note' && (!value || value.trim() !== value))) invalid(key)
      row[key] = value
    }
    if (!modes.includes(record.mode)) invalid('mode')
    if (!['baseline', 'synklix'].includes(record.arm)) invalid('arm')
    if (typeof record.correct !== 'boolean') invalid('correct')
    Object.assign(row, { arm: record.arm, mode: record.mode, correct: record.correct })
    for (const key of measures) {
      const value = record[key]
      if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1e12 ||
          (!['usd', 'ms'].includes(key) && !Number.isSafeInteger(value)))) invalid(key)
      row[key] = value
    }
    if (row.cached !== null && row.input !== null && row.cached > row.input) invalid('cached')
    bytes += encoder.encode(JSON.stringify(row)).length
    if (bytes > 32 * 1024 * 1024) invalid('dataset size')
    return row
  })
}

function totals(rows) {
  const result = { n: rows.length, correct: rows.filter(row => row.correct).length }
  result.accuracy = result.n ? result.correct / result.n : null
  for (const key of measures) {
    // Compensated sum for small per-request prices. An unknown charge invalidates the total.
    let sum = 0, error = 0
    for (const row of rows) {
      if (row[key] === null) { sum = null; break }
      const value = row[key] - error
      const next = sum + value
      error = (next - sum) - value
      sum = next
    }
    result[key] = result.n ? sum : null
  }
  result.tokens = result.input === null || result.output === null ? null : result.input + result.output
  result.unit = result.correct && result.usd !== null ? result.usd / result.correct : null
  return result
}

export function compareRows(rows) {
  if (new Set(rows.map(r => r.mode)).size > 1) throw new TypeError('Choose a single mode')
  const groups = groupRows(rows)
  const paired = groups.filter(g => g.baseline && g.synklix)
  const baseline = totals(paired.map(g => g.baseline))
  const synklix = totals(paired.map(g => g.synklix))
  const outcomes = [0, 0, 0, 0]
  for (const g of paired) outcomes[Number(!g.synklix.correct) * 2 + Number(!g.baseline.correct)]++
  const relative = baseline.unit > 0 && synklix.unit !== null ? synklix.unit / baseline.unit - 1 : null
  const change = Number.isFinite(relative) ? relative : null
  return { groups, baseline, synklix, outcomes, change, unmatched: groups.length - paired.length }
}

export function cohorts(rows) {
  const sets = new Map()
  for (const row of rows) {
    const key = JSON.stringify([row.mode, row.suite, row.agent])
    if (!sets.has(key)) sets.set(key, [])
    sets.get(key).push(row)
  }
  return [...sets.values()].map(records => {
    const { suite, agent, mode } = records[0]
    return { suite, agent, mode, records, ...compareRows(records) }
  }).sort((a, b) => b.baseline.n - a.baseline.n)
}

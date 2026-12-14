import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const records = JSON.parse(readFileSync(new URL('./measurements.json', import.meta.url)))
const arms = ['full', 'v74', 'v75', 'v76']
function summarize(rows, arm) {
  const result = { exact: 0, input: 0, output: 0, rereads: 0 }
  for (const row of rows) {
    const values = row[arm]
    assert.equal(values.length, 4)
    const [ok, input, output, read] = values
    assert([0, 1].includes(ok) && [0, 1].includes(read))
    assert([input, output].every((x) => Number.isSafeInteger(x) && x >= 0))
    result.exact += ok
    result.input += input
    result.output += output
    result.rereads += read
  }
  result.tokens = result.input + result.output
  result.usdPerThousandCorrect = (result.input * 0.15 + result.output * 0.6) / 1000 / result.exact
  return result
}
assert.equal(records.length, 700)
for (const [suite, n, repos] of [
  ['original', 500, 40],
  ['followUp', 200, 22],
]) {
  const data = records.filter((x) => x.suite === suite)
  assert.equal(data.length, n)
  assert.equal(new Set(data.map((x) => x.repo)).size, repos)
  const full = summarize(data, 'full'),
    chosen = summarize(data, 'v76')
  console.log(suite, n, 'tasks')
  console.table(Object.fromEntries(arms.map((arm) => [arm, summarize(data, arm)])))
  console.log('Token reduction', (100 * (1 - chosen.tokens / full.tokens)).toFixed(2) + '%')
  console.log(
    'Cost reduction per match',
    (100 * (1 - chosen.usdPerThousandCorrect / full.usdPerThousandCorrect)).toFixed(2) + '%',
  )
  for (const kind of ['lookup', 'dependency', 'completion']) {
    const rows = data.filter((x) => x.kind === kind)
    console.log(
      kind,
      rows.length,
      'tasks, full and 7.6 matches',
      summarize(rows, 'full').exact,
      summarize(rows, 'v76').exact,
    )
  }
}

export const names = { live: 'Live', replay: 'Replay', local: 'Local' }
const descriptions = {
  live: 'Recorded live runs',
  replay: 'Offline replay · simulated charges',
  local: 'Local runs · supplied costs only',
}
const number = n => n.toLocaleString('en-US', { maximumFractionDigits: 2 })
const percent = n => (n * 100).toFixed(1) + '%'
const money = n => '$' + (n === 0 ? '0.00' : n.toLocaleString('en-US', {
  minimumSignificantDigits: 3, maximumSignificantDigits: 5,
}))
const signed = (n, format) => (n < 0 ? '−' : n > 0 ? '+' : '') + format(Math.abs(n))
const points = n => signed(n * 100, v => v.toFixed(1) + ' pp')
const metrics = [
  ['Accuracy', 'accuracy', percent], ['Cost / correct', 'unit', money], ['Total cost', 'usd', money],
  ['API calls', 'calls', number], ['Tool calls', 'tools', number], ['Total tokens', 'tokens', number],
  ['Input', 'input', number], ['Cached input', 'cached', number], ['Output', 'output', number],
  ['Time, ms', 'ms', number],
]

export function presentation({ baseline: a, synklix: b, change, unmatched }, mode) {
  const hasCost = change !== null && Math.abs(change) < 10000
  const diff = b.accuracy - a.accuracy
  const title = hasCost ? 'Cost per correct task' : 'Accuracy change'
  let caption = 'Accuracy ' + points(diff) + ' vs baseline.'
  if (diff < 0 && change < 0) caption = 'Lower cost with lower accuracy (' + points(diff) + ').'
  if (!hasCost) caption = !a.n ? 'No matching task pairs in this selection.'
    : a.usd === null || b.usd === null ? 'Missing cost data. Only fully metered totals are shown.'
    : !a.correct || !b.correct ? 'One arm has no correct tasks. A unit cost is undefined.'
    : a.unit === 0 ? 'Zero baseline cost. Relative cost is undefined.' : 'See absolute costs below.'
  const highlight = !a.n ? '—' : hasCost ? signed(change, percent) : points(diff)
  const tone = diff < 0 || change > 0 ? 'warn' : hasCost && change < -0.0005 ? 'good' : ''
  const values = [a, b].map(t => hasCost ? t.unit : t.accuracy)
  const labels = values.map(v => v === null ? '—' : (hasCost ? money(v) : percent(v)))
  const scale = hasCost ? Math.max(...values) : 1
  const widths = values.map(v => v / scale * 100)
  const rows = metrics.map(([label, key, format]) => {
    const x = a[key], y = b[key]
    const delta = x === null || y === null ? '—' : key === 'accuracy' ? points(y - x)
      : x === y || Math.abs(y - x) <= 1e-12 * Math.abs(x) ? '0' : signed(y - x, format)
    return [label, x === null ? '—' : format(x), y === null ? '—' : format(y), delta]
  })
  const scope = descriptions[mode] + ' · ' + number(a.n) + ' matched · ' + number(unmatched) + ' unpaired'
  return { title, highlight, tone, caption, labels, widths, rows, scope }
}

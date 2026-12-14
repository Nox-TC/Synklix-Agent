'use strict'
const el = (id) => document.getElementById(id)
const data = JSON.parse(el('data').textContent)
const num = (n) => n.toLocaleString('en-US')
const sum = (a, k) => a.reduce((s, r) => s + r[k], 0)
const med = (a, k) => {
  const b = a.map((r) => r[k]).sort((x, y) => x - y)
  return (b[Math.floor(b.length / 2)] + b[Math.floor((b.length - 1) / 2)]) / 2
}
const change = (v, b) =>
  b > 0 && v !== null ? (v > b ? '+' : '') + (100 * (v / b - 1)).toFixed(1) + '%' : '—'
const esc = (x) => String(x).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const option = (id, v, title) => el(id).add(new Option(title, v))
const name = (key) => esc(data.names[key])
const baseline = data.baseline,
  candidate = data.candidate
const row = (cells) => '<tr>' + cells.map((c) => '<td>' + c + '</td>').join('') + '</tr>'
el('brand').textContent = data.title
el('subtitle').textContent = data.subtitle
for (const [v, title] of Object.entries(data.labels)) option('family', v, title)
for (const v of new Set(data.rows.map((r) => r.language).filter(Boolean))) option('language', v, v)
el('ablation').hidden = !data.cuts.length
el('cuts').innerHTML = data.cuts
  .map((a) => row(a.map((x) => (typeof x === 'number' ? num(x) : esc(x)))))
  .join('')
let csv = ''
function draw() {
  const kind = el('family').value,
    price = el('price').value,
    order = el('order').value
  const lang = el('language')
  lang.disabled = kind === 'patch'
  const rows = data.rows.filter(
    (r) =>
      (kind ? kind === r.kind : r.kind !== 'patch') &&
      (lang.disabled || !lang.value || lang.value === r.language),
  )
  const report = [],
    tasks = new Map()
  for (const r of rows) {
    const key = r.kind + ' / ' + r.id
    if (!tasks.has(key)) tasks.set(key, new Map())
    tasks.get(key).set(r.arm, r)
  }
  for (const arm of Object.keys(data.names)) {
    const a = rows.filter((r) => r.arm === arm)
    if (!a.length || a.length !== tasks.size) continue
    const correct = a.filter((r) => r.correct).length,
      cost = sum(a, price) / 1e9
    report.push({
      arm,
      correct,
      n: a.length,
      quality: correct / a.length,
      unit: correct ? (cost * 1000) / correct : null,
      calls: sum(a, 'calls'),
      input: sum(a, 'input'),
      output: sum(a, 'output'),
      cached: sum(a, 'cached'),
      tokens: sum(a, 'tokens'),
      extra: sum(a, 'extra'),
      ms: med(a, 'time'),
      cost,
      setup: med(a, 'setup'),
      local: med(a, 'local'),
    })
  }
  const ours = report.find((r) => r.arm === candidate),
    base = report.find((r) => r.arm === baseline)
  el('scope').textContent = kind ? data.labels[kind] : 'All retrieval tasks'
  el('denominator').textContent =
    tasks.size +
    ' tasks per method. Relative changes compare ' +
    data.names[candidate] +
    ' with ' +
    data.names[baseline] +
    '.'
  el('pricing').textContent =
    price === 'nominal'
      ? 'All input is priced at the miss rate to control for prompt cache variation.'
      : 'Provider counters include cached tokens at the published discount. No subscription or local compute charges.'
  el('metrics').innerHTML = ours
    ? [
        ['Correct', ours.correct + ' / ' + ours.n],
        ['Tokens', change(ours.tokens, base.tokens)],
        ['Cost per correct', change(ours.unit, base.unit)],
        ['Extra reads', base.extra + ' → ' + ours.extra],
      ]
        .map(([label, v]) => '<div><b>' + v + '</b>' + label + '</div>')
        .join('')
    : 'No matching tasks'
  report.sort((a, b) =>
    order === 'quality' ? b.correct - a.correct : (a[order] ?? Infinity) - (b[order] ?? Infinity),
  )
  const max = Math.max(...report.map((r) => r.unit ?? 0), 0.00000001)
  el('ranking').innerHTML = report
    .map(
      (r) =>
        '<tr class="' +
        (r.arm === candidate ? 'us' : '') +
        '"><td>' +
        name(r.arm) +
        '</td><td>' +
        r.correct +
        ' / ' +
        r.n +
        '</td><td>' +
        num(r.tokens) +
        '</td><td>' +
        r.extra +
        '</td><td>' +
        (r.ms / 1000).toFixed(2) +
        ' s</td><td><span class="rail"><i style="width:' +
        (100 * r.unit) / max +
        '%"></i></span>' +
        (r.unit === null ? '—' : '$' + r.unit.toFixed(4)) +
        '</td><td class="' +
        (r.unit > base.unit ? 'bad' : 'good') +
        '">' +
        (r.arm === baseline ? '—' : change(r.unit, base.unit)) +
        '</td></tr>',
    )
    .join('')
  el('timing').innerHTML = report
    .map((r) =>
      row([
        name(r.arm),
        num(r.calls),
        num(r.input),
        num(r.cached),
        num(r.output),
        r.setup.toFixed(2),
        r.local.toFixed(2),
        '$' + r.cost.toFixed(6),
      ]),
    )
    .join('')
  el('heads').innerHTML =
    '<tr><th>Task</th>' + report.map((r) => '<th>' + name(r.arm) + '</th>').join('') + '</tr>'
  el('ledger').innerHTML = [...tasks]
    .map(
      ([k, t]) =>
        '<tr><td>' +
        esc(k) +
        '</td>' +
        report
          .map((r) => {
            const x = t.get(r.arm)
            return (
              '<td class="' +
              (x.correct ? 'good' : 'bad') +
              '">' +
              (x.correct ? '✓' : '×') +
              ' ' +
              num(x.tokens) +
              (x.extra ? ' +' : '') +
              '</td>'
            )
          })
          .join('') +
        '</tr>',
    )
    .join('')
  el('export').disabled = !ours
  const field = (x) =>
    '"' +
    String(x ?? '')
      .replace(/^[\s]*[=@+\-]/, "'$&")
      .replaceAll('"', '""') +
    '"'
  csv = ours
    ? Object.keys(report[0]).join(',') +
      '\n' +
      report.map((r) => Object.values(r).map(field).join(',')).join('\n')
    : ''
}
for (const s of document.querySelectorAll('select')) s.onchange = draw
el('export').onclick = () => {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
  a.download = 'synklix-74.csv'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}
draw()

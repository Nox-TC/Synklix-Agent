const $ = id => document.getElementById(id)
const data = JSON.parse($('data').textContent)
const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const unique = (rows, key) => [...new Set(rows.map(r => r[key]))].sort()
const present = new Set(unique(data.rows, 'mode'))
let current, page, selected, groups
const sets = cohorts(data.rows)
const perPage = 8

$('title').textContent = document.title = data.title
$('subtitle').textContent = data.subtitle
for (const mode of modes) {
  if (!present.has(mode)) continue
  const button = document.createElement('button')
  button.textContent = names[mode]
  button.value = mode
  button.onclick = () => setMode(mode)
  $('modes').append(button)
}

function options(id, rows) {
  const select = $(id)
  const fragment = document.createDocumentFragment()
  for (const name of unique(rows, id)) fragment.append(new Option(name, name))
  select.replaceChildren(fragment)
}

function setMode(mode) {
  data.mode = mode
  for (const b of $('modes').children) b.setAttribute('aria-pressed', String(b.value === mode))
  current = sets.filter(row => row.mode === mode)
  options('suite', current)
  selectCohort(current[0])
}
function selectCohort(item) {
  $('suite').value = item.suite
  options('agent', current.filter(r => r.suite === item.suite))
  $('agent').value = item.agent
  refresh()
}

function refresh() {
  const stats = current.find(r => r.suite === $('suite').value && r.agent === $('agent').value)
  selected = stats.records
  const { outcomes, baseline, synklix } = stats
  const p = presentation(stats, data.mode)
  $('hero').innerHTML = `<div><h2>${p.title}</h2><b class="${p.tone}">${p.highlight}</b><p>${p.caption}</p></div>
    <div class="right">${['Baseline','Synklix'].map((name, i) => `<div class="bar">
      <div class="between"><span>${name}</span><strong>${p.labels[i]}</strong></div>
      <div class="rail"><i style="width:${p.widths[i]}%"></i></div></div>`).join('')}
      <p>${p.scope}</p></div>`
  $('metrics').innerHTML = `<h2>Matched performance</h2><div class="scroll"><table>
    <thead><tr><th>Metric</th><th>Baseline</th><th>Synklix</th><th>Change</th></tr></thead>
    <tbody>${p.rows.map(row => '<tr>' + row.map(s => '<td>' + s + '</td>').join('') + '</tr>').join('')}</tbody></table></div>`
  const colors = ['#4353dc', '#11a58a', '#db8055', '#a8b5cc']
  const keys = ['Both correct', 'Only Synklix correct', 'Only baseline correct', 'Both incorrect']
  $('outcomes').innerHTML = `<h2>Task outcomes</h2><div class="big">${number(baseline.n)}</div>
    <p>Matched task pairs</p><div class="stack" aria-hidden="true">${outcomes.map((n,i) =>
      n ? `<i style="flex:${n};background:${colors[i]}"></i>` : '').join('')}</div>
    ${keys.map((label,i) => `<div class="key"><i style="background:${colors[i]}"></i>${label}<strong>${number(outcomes[i])}</strong></div>`).join('')}
    <p>Baseline got <strong>${number(baseline.correct)}</strong> correct. Synklix got <strong>${number(synklix.correct)}</strong> correct. Unpaired runs are excluded.</p>`
  $('cohorts').hidden = current.length < 2
  $('cohorts').innerHTML = `<h2>Compare agents and suites</h2><p>Each row shows baseline → Synklix. Select a row to inspect it.${current.length > 20 ? ' Showing the 20 largest groups.' : ''}</p>
    <div class="scroll"><table><thead><tr><th>Agent · suite</th><th>Pairs</th><th>Accuracy</th><th>Tokens</th><th>Cost / correct</th></tr></thead>
    <tbody>${current.slice(0,20).map((item, i) => {
      const { rows } = presentation(item, item.mode)
      return `<tr><td><button data-index="${i}" aria-pressed="${item === stats}">${escape(item.agent)} · ${escape(item.suite)}</button></td><td>${number(item.baseline.n)}</td>
        ${[0,5,1].map(k => '<td>' + rows[k][1] + ' → ' + rows[k][2] + '</td>').join('')}</tr>`
    }).join('')}</tbody></table></div>`
  for (const button of $('cohorts').querySelectorAll('button')) button.onclick = () => {
    selectCohort(current[button.dataset.index])
    $('title').scrollIntoView()
  }
  groups = stats.groups
  $('search').value = ''
  ledger(0)
}

function ledger(next) {
  const term = $('search').value.trim().toLowerCase()
  const filtered = !term ? groups : groups.filter(g =>
    [g.suite, g.task, g.agent, g.baseline?.note, g.synklix?.note].some(x => x?.toLowerCase().includes(term)))
  page = next
  const start = next * perPage
  $('tasks').innerHTML = filtered.slice(start, start + perPage).map(g => {
    const line = (row, label) => !row ? '' : `<tr><td>${label}</td>
      <td class="${row.correct ? 'pass' : 'miss'}">${row.correct ? 'Correct' : 'Incorrect'}</td>
      ${['usd','calls','tools','input','cached','output','ms'].map(k =>
        '<td>' + (row[k] === null ? '—' : k === 'usd' ? money(row[k]) : number(row[k])) + '</td>').join('')}
      </tr>${row.note ? `<tr><td colspan="9" class="note">${escape(row.note)}</td></tr>` : ''}`
    return `<tr><td class="group" colspan="9"><strong>${escape(g.task)}</strong> ${escape(g.suite)} · ${escape(g.agent)}
      ${g.baseline && g.synklix ? '' : ' · Unpaired'}</td></tr>` + line(g.baseline,'Baseline') + line(g.synklix,'Synklix')
  }).join('')
  $('count').textContent = filtered.length ? `${start+1}–${Math.min(start+perPage,filtered.length)} of ${number(filtered.length)} tasks` : 'No matching tasks'
  $('prev').disabled = !page
  $('next').disabled = start + perPage >= filtered.length
}

$('export').onclick = () => {
  const link = document.createElement('a')
  link.download = 'synklix-' + data.mode + '.json'
  link.href = URL.createObjectURL(new Blob([JSON.stringify(selected)], {type:'application/json'}))
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
$('suite').onchange = () => selectCohort(current.find(r => r.suite === $('suite').value))
$('agent').onchange = refresh
$('search').oninput = () => ledger(0)
$('prev').onclick = () => ledger(page - 1)
$('next').onclick = () => ledger(page + 1)
setMode(data.mode)

'use strict'
const $ = (id) => document.getElementById(id)
const node = (tag, text, cls) => {
  const el = document.createElement(tag)
  if (text !== undefined) el.textContent = text
  if (cls) el.className = cls
  return el
}
const live = document.documentElement.dataset.live === 'true'
let rows = JSON.parse($('data').textContent)
let visible = [], page = 0
const pageSize = 12
const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 9 })
const num = (x) => x == null ? '—' : fmt.format(x)
const usd = (x) => x == null ? '—' : money.format(x)
const pct = (n, d) => d ? num(100 * n / d) + '%' : '—'
const sum = (rs, key) => rs.reduce((a, r) => a + r[key], 0)
const timed = (r) => r.ms !== undefined && r.timed !== false
const latency = (x) => x == null ? '—' : x > 0 && x < 0.01 ? '<0.01 ms' : num(x) + ' ms'
const metric = (label, value, note, cls) => {
  const box = node('div', undefined, 'stat')
  box.append(node('p', label), node('b', value, cls), node('p', note))
  return box
}
function summary() {
  const n = visible.length
  const times = visible.filter(timed).map((r) => r.ms).sort((a,b) => a-b)
  const pairs = visible.filter((r) => r.before != null && r.after != null)
  const before = sum(pairs, 'before'), after = sum(pairs, 'after')
  const cost = visible.filter((r) => r.usd != null)
  const coverage = (rs) => num(rs.length) + ' of ' + num(n) + ' events'
  const sessions = new Set(visible.map((r) => r.session)).size
  $('stats').replaceChildren(
    metric('Events', num(n), num(sessions) + (sessions === 1 ? ' session' : ' sessions')),
    metric('View reduction', pct(before - after, before), coverage(pairs),
      before > after ? 'positive' : before < after ? 'negative' : ''),
    metric('P95 latency', latency(times[Math.ceil(times.length * 0.95) - 1]), coverage(times)),
    metric('Reported cost', usd(cost.length ? sum(cost, 'usd') : null), coverage(cost)),
  )
  const rail = node('div', undefined, 'rail')
  $('mix').replaceChildren(rail)
  for (const [status, label, c] of [['completed','Completed','green'],['escalate','Escalated','amber'],
    ['rejected','Rejected','violet'],['failed','Failed','red']]) {
    const count = visible.filter((r) => r.status === status).length
    const part = node('span'), row = node('div', undefined, 'flex legendrow'), dot = node('i', undefined, 'dot')
    part.style.width = n ? 100 * count / n + '%' : '0'
    part.style.background = dot.style.color = 'var(--' + c + ')'
    rail.append(part)
    row.append(dot, node('span', label), node('b', num(count)), node('small', pct(count, n)))
    $('mix').append(row)
  }
  const ratio = (key) => {
    const known = visible.filter((r) => r[key] != null)
    return known.length ? num(known.filter((r) => r[key]).length) + '/' + num(known.length) : '—'
  }
  $('mix').append(node('p', 'Correct ' + ratio('correct') + '  ·  Verified ' + ratio('verified') +
    '  ·  Reread ' + ratio('reread')))
  $('compared').textContent = pairs.length ? 'All paired events   ·   ' + num(before) + ' before   →   ' +
    num(after) + ' after   ·   ' + num(before - after) + ' omitted from views' : 'Waiting for paired before and after counts.'
  plot(pairs)
  const usage = ['input','cached','output','sourceReads'].map((key,i) => {
    const known = visible.filter((r) => r[key] != null)
    return metric(['Input tokens','Cached input','Output tokens','Source reads'][i],
      num(known.length ? sum(known,key) : null), coverage(known))
  })
  $('usage').replaceChildren(...usage)
}
function plot(pairs) {
  const area = $('plot')
  area.replaceChildren()
  if (!pairs.length) {
    area.append(node('div', 'No paired measurements', 'empty'))
    return
  }
  const width = Math.max(260, area.clientWidth)
  const data = pairs.slice(-Math.floor((width - 63) / 16))
  const max = Math.max(1, ...data.flatMap((r) => [r.before,r.after]))
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg')
  const draw = (tag, attrs, text) => {
    const item = document.createElementNS(svg.namespaceURI, tag)
    for (const [k,v] of Object.entries(attrs)) item.setAttribute(k, v)
    if (text != null) item.textContent = text
    svg.append(item)
    return item
  }
  svg.setAttribute('viewBox','0 0 ' + width + ' 198')
  svg.setAttribute('role','img')
  svg.setAttribute('aria-label','Before and after token counts for the last ' + data.length + ' paired events')
  const compact = new Intl.NumberFormat('en-US',{ notation:'compact', maximumFractionDigits:1 })
  for (const y of [0,0.5,1]) {
    const level = 166 - y * 152
    draw('line',{ x1:48,x2:width,y1:level,y2:level,stroke:'#e1e6f0' })
    draw('text',{ x:40,y:level+4,'text-anchor':'end' },compact.format(y * max))
  }
  const step = (width-48)/data.length, w = Math.min(20, step*0.35)
  data.forEach((r,i) => {
    for (const key of ['before','after']) {
      const h = 152 * r[key] / max
      const x = 48 + step*(i+0.5) + (key === 'before' ? -w-1 : 1)
      const bar = draw('rect',{ x,y:166-h,width:w,height:h,rx:Math.min(3,w/3),
        fill:key === 'before' ? '#adb8db' : '#4956cf' })
      const title = document.createElementNS(svg.namespaceURI,'title')
      title.textContent = r.op + ' #' + r.seq + ' · ' + key + ' ' + num(r[key])
      bar.append(title)
    }
  })
  draw('text',{x:48,y:190},'Last ' + data.length + ' pairs')
  draw('text',{x:width,y:190,'text-anchor':'end'},'Latest →')
  area.append(svg)
}
function filters() {
  for (const key of ['origin','session']) {
    const sel = $(key)
    const previous = sel.value
    const values = [...new Set(rows.map((r) => r[key]))].sort()
    if (values.length === sel.options.length - 1 && values.every((v,i) => sel.options[i+1].value === v)) continue
    sel.replaceChildren(sel.options[0], ...values.map((v) => new Option(v,v)))
    if (values.includes(previous)) sel.value = previous
  }
}
function ledger() {
  const query = $('search').value.toLowerCase().trim()
  const status = $('status').value
  const items = visible.filter((r) => (!status || r.status === status) && (!query ||
    [r.op,r.id,r.session,r.reason,r.strategy,r.origin].some((v) => v?.toLowerCase().includes(query)))).reverse()
  page = Math.min(page, Math.max(0, Math.ceil(items.length/pageSize)-1))
  const start = page * pageSize
  const open = new Set([...$('events').querySelectorAll('details[open]')].map((e) => e.dataset.key))
  const head = node('div',undefined,'grid label')
  for (const value of ['Time','Operation','Status','Strategy','Before → After','Latency','USD'])
    head.append(node('span',value))
  $('events').replaceChildren(head)
  for (const r of items.slice(start,start+pageSize)) {
    const detail = node('details'), row = node('summary', undefined, 'grid'), fields = node('dl')
    detail.dataset.key = JSON.stringify([r.session,r.id,r.seq])
    detail.open = open.has(detail.dataset.key)
    row.append(node('span',r.at.slice(11,19)),node('span',r.op),node('span',r.status,'tag ' + r.status),
      node('span',r.strategy ?? '—'),node('span',num(r.before) + ' → ' + num(r.after)),
      node('span',timed(r) ? latency(r.ms) : '—'),node('span',usd(r.usd)))
    for (const [key,label] of Object.entries({
      id:'Event ID',session:'Session',seq:'Sequence',at:'Recorded at',origin:'Origin',op:'Operation',
      strategy:'Strategy',kind:'Kind',reason:'Reason',before:'Before',after:'After',usd:'USD',input:'Input',
      output:'Output',cached:'Cached',sourceReads:'Source reads',calls:'Calls',verified:'Verified',
      correct:'Correct',reread:'Reread',refined:'Refined',fallback:'Fallback',cacheHit:'Cache hit',
      retry:'Retry',recovered:'Recovered',target:'Token target',framedTokens:'Framed tokens',
      alternatives:'Alternatives',errorProbability:'Predicted error',rereadProbability:'Predicted reread',
    })) {
      const pair = node('div')
      pair.append(node('dt',label),node('dd',r[key] ?? '—'))
      fields.append(pair)
    }
    detail.append(row,fields)
    $('events').append(detail)
  }
  if (!items.length) $('events').append(node('div',rows.length ? 'No matching events' : 'No events recorded', 'empty'))
  $('range').textContent = items.length ? (start+1) + '–' + Math.min(items.length,start+pageSize) + ' of ' + num(items.length) : '0 events'
  $('prev').disabled = page === 0
  $('next').disabled = start + pageSize >= items.length
}
function refresh() {
  filters()
  visible = rows.filter((r) => (!$('origin').value || $('origin').value === r.origin) &&
    (!$('session').value || $('session').value === r.session))
  const last = visible.at(-1)
  $('updated').textContent = last ? 'Latest event · ' + last.at.slice(0,19).replace('T',' ') + ' UTC' :
    rows.length ? 'No events in this selection' : live ? 'Waiting for the first event' : 'Empty snapshot'
  summary()
  ledger()
}
for (const key of ['origin','session']) $(key).onchange = () => { page = 0; refresh() }
for (const key of ['status','search']) $(key).oninput = () => { page = 0; ledger() }
$('prev').onclick = () => { page--; ledger() }
$('next').onclick = () => { page++; ledger() }
window.addEventListener('resize', () => plot(visible.filter((r) => r.before != null && r.after != null)))
refresh()
if (live) {
  const stream = new EventSource('events')
  function status(label, css = '') {
    $('state').textContent = label
    $('state').className = css
    $('export').hidden = css !== 'live'
    $('alert').hidden = css !== 'stale'
    $('alert').textContent = 'Updates interrupted. Displayed values may be stale.'
  }
  status('Connecting')
  for (const type of ['reset','append']) stream.addEventListener(type, (event) => {
    const incoming = JSON.parse(event.data)
    rows = type === 'reset' ? incoming : rows.concat(incoming)
    status('Live','live')
    refresh()
  })
  stream.addEventListener('unavailable', () => status('Unavailable','stale'))
  stream.onerror = () => status('Reconnecting','stale')
}

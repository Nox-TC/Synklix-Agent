import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { normalizeRows, cohorts } from './summary.js'

const read = file => readFileSync(new URL(file, import.meta.url), 'utf8')

export function renderDashboard(records, {
  title = 'Agent cost report', subtitle = '', mode,
} = {}) {
  const rows = normalizeRows(records)
  const present = new Set(rows.map(row => row.mode))
  cohorts(rows)
  mode ??= ['live', 'replay', 'local'].find(kind => present.has(kind))
  if (!present.has(mode)) throw new TypeError('Unavailable mode')
  if (typeof title !== 'string' || !title.trim() || title.length > 160 ||
      typeof subtitle !== 'string' || subtitle.length > 600) throw new TypeError('Invalid dashboard heading')
  const data = JSON.stringify({ rows, title, subtitle, mode }).replaceAll('<', '\\u003c')
  const script = "'use strict';\n" + (read('summary.js') + read('format.js')).replace(/^export /gm, '') + read('view.js')
  const digest = createHash('sha256').update(script).digest('base64')
  return read('view.html')
    .replace('@@HASH@@', digest)
    .replace('@@CSS@@', () => read('view.css'))
    .replace('@@JS@@', () => script)
    .replace('@@DATA@@', () => data)
}

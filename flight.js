#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { readFlight, flightReport } from './src/flight75/index.js'
import { analyzeFlight } from './src/diagnostics76/index.js'
import { renderMonitor } from './src/monitor75/index.js'
const [directory, session, out, ...extra] = process.argv.slice(2)
if (!session || extra.length) {
  console.error('Usage: synklix-flight PRIVATE_DIR SESSION_ID [NEW_REPORT.html]')
  if (directory !== '--help') process.exitCode = 1
} else {
  try {
    const rows = readFlight(directory, session)
    if (out) writeFileSync(out, renderMonitor(rows), { flag: 'wx', mode: 0o600 })
    console.log(JSON.stringify({ ...flightReport(rows), analysis: analyzeFlight(rows) }, null, 2))
  } catch {
    console.error('Cannot verify the flight or create a new report.')
    process.exitCode = 1
  }
}

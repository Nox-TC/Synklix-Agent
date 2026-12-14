#!/usr/bin/env node
import { renderCostDashboard } from '../../src/dashboard74/index.js'
import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { renderDashboard } from '../../src/dashboard72/index.js'

const [input, output] = process.argv.slice(2)
if (!input || !output || process.argv.length !== 4)
  throw new Error('Usage: node bench/dashboard72/render.js INPUT.json OUTPUT.html')
if (statSync(input).size > 64 * 1024 * 1024) throw new Error('Input exceeds 64 MiB')
const data = JSON.parse(readFileSync(input, 'utf8'))
const html =
  data.names && data.records
    ? renderCostDashboard(data)
    : Array.isArray(data)
      ? renderDashboard(data)
      : renderDashboard(data.records, data)
writeFileSync(output, html, { flag: 'wx', mode: 0o600 })
console.log('Wrote ' + output)

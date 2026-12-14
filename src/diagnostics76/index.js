import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check } from '../core.js'
import { readFlight } from '../flight75/index.js'

const counter = (n) => Number.isSafeInteger(n) && n >= 0
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const findingsByType = {
  'repeated-requests': 'Send identical requests once per snapshot. Record explicit refreshes separately.',
  'duplicate-context': 'Acknowledge earlier context and request a delta before resending it.',
  'large-frames': 'Inspect the largest framed responses and paginate output that the agent does not retain.',
  'framing-overhead': 'Choose a compact response shape when metadata dominates the source view.',
  'target-overruns': 'Check why adaptive selection exceeded its target and use a hard limit when needed.',
  'budget-failures':
    'Reduce the requested range or use a wider view only when the previous evidence was insufficient.',
  'repeat-reads':
    'Check whether a follow-up used unseen source ranges. A follow-up alone does not establish duplicate output.',
  retries: 'Inspect initial context selection and prioritize cases that triggered another attempt.',
  'stale-context': 'Carry forward only evidence tied to the current source revision.',
  'operation-failures': 'Read the earlier failed operation before retrying or expanding its context.',
  'verified-misses': 'Revisit initial context selection for outcomes that failed independent verification.',
}

// Signals can overlap. Their token counts are local observations, never a sum of savings.
export function analyzeFlight(rows, { largeFrameTokens = 1200 } = {}) {
  check(
    Array.isArray(rows) && rows.length <= 50000 && counter(largeFrameTokens) && largeFrameTokens > 0,
    'DIAGNOSTICS',
    'Expected at most 50,000 rows and a positive frame threshold',
  )
  const seenRequests = new Set()
  const seenResponses = new Set()
  const findings = new Map()
  const coverage = {
    views: 0,
    frames: 0,
    targets: 0,
    providerUsage: 0,
    providerCost: 0,
    cachedInput: 0,
    timed: 0,
    requestDigests: 0,
    responseDigests: 0,
  }
  const totals = {
    sourceTokens: 0,
    framedTokens: 0,
    providerInputTokens: null,
    providerOutputTokens: null,
    cachedInputTokens: null,
    providerUSD: null,
  }

  function flag(type, position, tokens) {
    if (!findings.has(type))
      findings.set(type, {
        type,
        events: 0,
        localTokens: null,
        examples: [],
        suggestion: findingsByType[type],
      })
    const finding = findings.get(type)
    finding.events++
    if (counter(tokens)) finding.localTokens = (finding.localTokens ?? 0) + tokens
    if (finding.examples.length < 8) finding.examples.push(position)
  }

  for (const [index, row] of rows.entries()) {
    check(row && typeof row === 'object' && !Array.isArray(row), 'DIAGNOSTICS', 'Invalid journal row')
    const position = index + 1
    const { after, framedTokens, target, input, output, usd, status, reason } = row
    if (counter(after)) {
      coverage.views++
      totals.sourceTokens += after
    }
    if (counter(framedTokens)) {
      coverage.frames++
      totals.framedTokens += framedTokens
      if (framedTokens >= largeFrameTokens) flag('large-frames', position, framedTokens)
      if (counter(after) && framedTokens - after >= 100 && framedTokens - after >= after)
        flag('framing-overhead', position, framedTokens - after)
    }
    if (counter(target) && counter(after)) {
      coverage.targets++
      if (after > target) flag('target-overruns', position, after - target)
    }
    if (counter(input) && counter(output)) {
      coverage.providerUsage++
      totals.providerInputTokens = (totals.providerInputTokens ?? 0) + input
      totals.providerOutputTokens = (totals.providerOutputTokens ?? 0) + output
      if (counter(row.cached) && row.cached <= input) {
        coverage.cachedInput++
        totals.cachedInputTokens = (totals.cachedInputTokens ?? 0) + row.cached
      }
    }
    if (Number.isFinite(usd) && usd >= 0) {
      coverage.providerCost++
      totals.providerUSD = (totals.providerUSD ?? 0) + usd
    }
    if (row.timed !== false && Number.isFinite(row.ms) && row.ms >= 0) coverage.timed++
    if (typeof row.session === 'string' && row.session.length <= 128) {
      if (hash(row.request)) {
        coverage.requestDigests++
        const request = JSON.stringify([
          row.session,
          row.request,
          counter(row.parent) ? row.parent : null,
          counter(row.baseSeq) ? row.baseSeq : null,
        ])
        if (seenRequests.has(request)) flag('repeated-requests', position, after)
        seenRequests.add(request)
      }
      if (hash(row.response)) {
        coverage.responseDigests++
        if (after > 0 && counter(after) && status === 'completed') {
          const response = JSON.stringify([row.session, row.response])
          if (seenResponses.has(response)) flag('duplicate-context', position, after)
          seenResponses.add(response)
        }
      }
    }
    if (row.reread === true) flag('repeat-reads', position)
    if (row.retry === true || (counter(row.attempts) && row.attempts > 1)) flag('retries', position)
    if (reason === 'STALE') flag('stale-context', position)
    if (['hard-cap', 'hard-budget', 'line-over-budget', 'BUDGET'].includes(reason))
      flag('budget-failures', position)
    if (['escalate', 'rejected', 'failed'].includes(status)) flag('operation-failures', position)
    if (row.verified === true && row.correct === false) flag('verified-misses', position)
  }

  return {
    events: rows.length,
    coverage,
    totals,
    findings: [...findings.values()],
  }
}

export function inspectFlight(directory, session, options) {
  return analyzeFlight(readFlight(directory, session), options)
}

const relativePath = (path) =>
  typeof path === 'string' &&
  path.length > 0 &&
  path.length <= 1024 &&
  path.isWellFormed() &&
  !/[\\:\x00-\x1f\x7f]/.test(path) &&
  path.split('/').every((part) => part && part !== '.' && part !== '..')

const source = (text) =>
  typeof text === 'string' &&
  text.isWellFormed() &&
  !text.includes('\0') &&
  Buffer.byteLength(text) <= 1024 * 1024

const helper = fileURLToPath(new URL('./transaction.py', import.meta.url))

function transact(rootHandle, request) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-I', '-S', '-B', helper], {
      stdio: ['pipe', 'pipe', 'ignore', rootHandle.fd],
    })
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (data) => {
      if (stdout.length < 512 * 1024) stdout += data
    })
    child.stdin.on('error', () => {})
    const timer = request.op === 'stage' ? setTimeout(() => child.kill('SIGKILL'), 120000) : null
    timer?.unref()
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      try {
        check(code === 0, 'CHANGE', 'Cannot run the local change transaction')
        resolve(JSON.parse(stdout))
      } catch (error) {
        reject(error)
      }
    })
    child.stdin.end(JSON.stringify(request))
  })
}

export async function verifiedChange({ root, edits, verify, exclude = [] } = {}) {
  check(
    typeof root === 'string' &&
      root.trim() &&
      typeof verify === 'function' &&
      Array.isArray(edits) &&
      edits.length > 0 &&
      edits.length <= 32 &&
      Array.isArray(exclude) &&
      exclude.length <= 128 &&
      Array.from(exclude).every((name) => relativePath(name) && !name.includes('/')),
    'CHANGE',
    'Expected a checkout, explicit edits and a host verifier',
  )
  const changes = []
  const paths = new Set()
  let bytes = 0
  for (const edit of edits) {
    const { path, before, after } = edit ?? {}
    check(
      relativePath(path) && !paths.has(path) && source(before) && source(after) && before !== after,
      'CHANGE',
      'Expected unique relative paths and complete UTF-8 before and after contents',
    )
    bytes += Buffer.byteLength(before) + Buffer.byteLength(after)
    check(bytes <= 8 * 1024 * 1024, 'LIMIT', 'Edit transaction exceeds 8 MiB')
    paths.add(path)
    changes.push({ path, before, after })
  }
  check(constants.O_NOFOLLOW && constants.O_DIRECTORY, 'CHANGE', 'POSIX descriptor support required')
  const assumed = resolve(root)
  check((await lstat(assumed)).isDirectory(), 'CHANGE', 'Expected a regular directory')
  const base = await realpath(assumed)
  const temp = await realpath(tmpdir())
  const inside = relative(base, temp)
  check(
    inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside),
    'CHANGE',
    'The temporary directory must be outside the checkout',
  )
  const rootHandle = await open(base, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const order = [...paths]
  let directory
  try {
    directory = await mkdtemp(join(temp, 'synklix-change-'))
    const staged = await transact(rootHandle, {
      op: 'stage',
      base,
      directory,
      changes,
      exclude,
    })
    if (staged.status !== 'staged') return staged
    let verdict
    try {
      verdict = await verify({ directory, paths: order.slice() })
    } catch {
      return { status: 'rejected', reason: 'verifier-error', paths: order }
    }
    if (!verdict || typeof verdict.passed !== 'boolean')
      return { status: 'rejected', reason: 'invalid-verdict', paths: order }
    if (!verdict.passed)
      return {
        status: 'rejected',
        reason: 'verification-failed',
        paths: order,
      }
    return await transact(rootHandle, {
      op: 'apply',
      base,
      directory,
      changes,
      exclude,
      revision: staged.revision,
    })
  } finally {
    try {
      if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 2 })
    } finally {
      await rootHandle.close()
    }
  }
}

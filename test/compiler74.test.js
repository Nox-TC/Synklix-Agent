import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createBudgetCompiler, planTransfer } from '../src/compiler74/index.js'
import { applyDelta, createBackgroundAgent } from 'synklix-agent'
const list = Array.from({ length: 340 }, (_, i) => '// filler ' + i + '\r\n')
list[160] = 'export function feeTotal(n){return n*0.2}\r\n'
const text = list.join(''),
  files = [{ path: 'bill.js', text }],
  query = 'Where is feeTotal defined?'
function temp(t) {
  const base = mkdtempSync(join(tmpdir(), 'skx74-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'project')
  mkdirSync(root)
  writeFileSync(join(root, 'bill.js'), text)
  return { root, directory: join(base, 'idx') }
}
test('progressive reads cover all lines exactly once and only across retained bases', (t) => {
  const c = createBudgetCompiler({ files })
  t.after(() => c.close())
  let r = c.compile({ query, strategy: 'line' })
  const seen = new Set()
  const visit = (rep) => {
    for (const range of rep.spans)
      for (let l = range.start; l <= range.end; l++) {
        assert(!seen.has(l))
        seen.add(l)
      }
  }
  assert.equal(r.mode, 'focused')
  visit(r)
  r = c.more(r.id, { radius: 3 })
  assert(r.text.length > 0)
  visit(r)
  r = c.compile({ query, strategy: 'line', base: r.id })
  assert.equal(r.tokens, 0)
  do {
    r = c.more(r.id, { all: true, maxTokens: 220 })
    assert(r.tokens <= 220)
    visit(r)
  } while (!r.complete)
  assert.equal(seen.size, list.length)
  assert.equal(c.more(r.id, { all: true }).tokens, 0)
  c.replace([{ path: 'bill.js', text: text + '// change' }])
  assert.throws(() => c.more(r.id), { code: 'STALE' })
})
test('overlapping requests and budget guards cannot silently discard evidence', (t) => {
  const c = createBudgetCompiler({ files, hardMaxTokens: 400 })
  t.after(() => c.close())
  const a = c.compile({ query, strategy: 'line' })
  assert.throws(() => c.more(a.id, { path: '../private', start: 1, end: 3 }))
  assert.throws(() => c.more(a.id, { all: true, maxTokens: 401 }))
  assert.equal(c.more(a.id, { all: true, maxTokens: 1 }).status, 'escalate')
  assert.throws(() => c.feedback({ id: a.id, success: true, verified: false }))
  assert.equal(c.feedback({ id: a.id, success: true, verified: true }).reviews, 1)
  assert.throws(() => c.feedback({ id: a.id, success: true, verified: true }), { code: 'STALE' })
})
test('host validation causes at most one recovery, with both usage receipts', async (t) => {
  const c = createBudgetCompiler({ files })
  t.after(() => c.close())
  const ask = async ({ mode }) => ({ needsFull: false, answer: mode, usage: { calls: 1 } })
  const r = await c.answer({ query, strategy: 'line' }, ask, (x) => x === 'full')
  assert.equal(r.verified, true)
  assert.equal(r.attempts.length, 2)
  const failed = await c.answer({ query, strategy: 'line' }, ask, () => false)
  assert.equal(failed.status, 'escalate')
  assert.equal(failed.attempts.length, 2)
  assert.equal((await c.answer({ query }, ask)).verified, false)
})
test('cache pricing needs the exact prefix, never treats an arbitrary token count as a hit', () => {
  const next = text + '// changed'
  const opts = { rates: { hit: 0.003, input: 0.15 }, minCache: 128 }
  const a = planTransfer(text, next, opts)
  assert.equal(a.transport, 'delta')
  assert.equal(applyDelta(text, a.text), next)
  const b = planTransfer(text, next, { ...opts, cachedPrefix: text })
  assert.equal(b.transport, 'text')
  assert(b.estimatedCached > 128)
  const c = planTransfer(text, next, { ...opts, cachedPrefix: text + 'stale' })
  assert.equal(c.estimatedCached, 0)
  assert.throws(() => planTransfer(text, next, { rates: { hit: 1, input: 0 } }))
})
test('worker RPC keeps host configuration private and handles stale IDs', async (t) => {
  const repository = temp(t)
  const agent = createBackgroundAgent({ repository })
  try {
    const view = await agent.run({ op: 'optimize', query, strategy: 'line' })
    assert(view.text.includes('feeTotal'))
    assert((await agent.run({ op: 'parallel', query: 'feeTotal' })).length)
    await assert.rejects(agent.run({ op: 'review-context', id: view.id, verified: true, success: true }), {
      code: 'POLICY',
    })
    writeFileSync(join(repository.root, 'bill.js'), text + '// new')
    await assert.rejects(agent.run({ op: 'more', id: view.id }), { code: 'STALE' })
  } finally {
    await agent.close()
  }
})
test('one-command local question needs no profile, secret or network', (t) => {
  const { root, directory } = temp(t)
  const output = execFileSync(
    process.execPath,
    [join(process.cwd(), 'agent.js'), '--here', '--ask=' + query],
    { cwd: root, env: { HOME: directory, PATH: process.env.PATH }, encoding: 'utf8' },
  )
  assert(JSON.parse(output).text.includes('feeTotal'))
})

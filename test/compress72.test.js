import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createToolContext } from '../src/compress72/index.js'
import { meter } from '../src/v6/codec.js'

const count = meter()
const repeated = (n, line) => Array.from({ length: n }, (_, i) => line(i)).join('\n')

function verify(text, options) {
  const ctx = createToolContext()
  const result = ctx.compact(text, options)
  assert.equal(result.exact, false)
  assert.ok(result.text.includes(result.id))
  assert.equal(result.tokens, count(result.text))
  assert.ok(result.tokens <= options.maxTokens)
  assert.equal(ctx.expand(result.id), text)
  const lines = text.split(/\r\n?|\n/)
  const covered = new Set()
  for (const row of result.excerpts) {
    covered.add(row.line)
    const start = row.column - 1
    assert.equal(lines[row.line - 1].slice(start, start + row.text.length), row.text)
  }
  assert.equal(result.droppedLines, result.totalLines - covered.size)
  assert.ok(result.text.isWellFormed())
  return result
}

test('small inputs and inclusive ranges recover original bytes and terminators', () => {
  const ctx = createToolContext()
  for (const text of ['', 'a\r\nb\rc\n', 'Hello 🌐 <|endoftext|>', '{"x":-0}']) {
    const r = ctx.compact(text)
    assert.equal(r.text, text)
    assert.ok(r.exact)
    assert.equal(r.droppedLines, 0)
    assert.equal(r.originalTokens, count(text))
    assert.equal(ctx.expand(r.id), text)
  }
  const r = ctx.compact('a\r\nb\rc\n')
  assert.equal(r.totalLines, 3)
  assert.equal(ctx.expand(r.id, { start: 2, end: 2 }), 'b\r')
  assert.equal(ctx.expand(r.id, { start: 2 }), 'b\rc\n')
  for (const range of [{ start: 0 }, { end: 4 }, { start: 2, end: 1 }, { start: 1.5 }])
    assert.throws(() => ctx.expand(r.id, range), { code: 'RANGE' })
})

test('search preserves file and line evidence, with query matches beyond the prefix', () => {
  const text = repeated(250, (i) => i === 217 ? 'lib/bill.ts:77:export const vatRate = 0.18' : 'src/a.ts:' + i + ':foo')
  const r = verify(text, { query: 'vatRate', maxTokens: 85 })
  assert.equal(r.kind, 'search')
  assert.match(r.text, /lib\/bill.ts:77:export const vatRate = 0.18/)
  assert.ok(r.droppedLines > 200)
})

test('source neighbors and failure traces survive noise', () => {
  const text = repeated(120, (i) => i === 90 ? 'function target() {' : i === 91 ? '  return 42' : '// noise ' + i)
  const result = verify(text, { kind: 'file', query: 'target', maxTokens: 96 })
  assert.match(result.text, /return 42/)
  const log = 'INFO running\n'.repeat(200) + 'ERROR test failed\n  at sample.ts:73\n' + 'INFO running\n'.repeat(20)
  const r = verify(log, { maxTokens: 88 })
  assert.equal(r.kind, 'log')
  assert.match(r.text, /ERROR test failed/)
  assert.match(r.text, /at sample.ts:73/)
})

test('JSON pointers keep raw numeric and escaped spellings, sibling context and duplicate keys', () => {
  const text = '{"rows":[' + '{"status":"ok"},'.repeat(100) +
    '{"a/b~":"alert","id":9007199254740993,"id":-0,"name":"\\u0041"}]}'
  const r = verify(text, { query: 'alert', maxTokens: 180 })
  assert.equal(r.kind, 'json')
  assert.equal(r.partialLines, 1)
  assert.equal(r.droppedFields, 104 - r.excerpts.length)
  assert.ok(r.excerpts.some((x) => x.pointer === '/rows/100/a~1b~0'))
  assert.deepEqual(r.excerpts.filter((x) => x.pointer === '/rows/100/id').map((x) => x.text),
    ['9007199254740993', '-0'])
  assert.ok(r.text.includes('"\\u0041"'))
})

test('malformed JSON falls back to original lines and giant single lines have visible clipping', () => {
  const invalid = '{\n' + '  missing,\n'.repeat(100) + 'bad token'
  const broken = verify(invalid, { kind: 'json', query: 'bad token', maxTokens: 80 })
  assert.equal(broken.kind, 'file')
  assert.match(broken.text, /bad token/)
  const long = 'a'.repeat(12000) + ' 🌐 needle ' + 'b'.repeat(5000)
  const result = verify(long, { query: 'needle', maxTokens: 70 })
  assert.equal(result.originalTokens, null)
  assert.match(result.text, /~ .*needle/)
  assert.ok(result.excerpts[0].clipped)
})

test('references stay local and expire, failed inputs do not evict', () => {
  const ctx = createToolContext({ capacity: 1 })
  const r = ctx.compact('first')
  assert.throws(() => createToolContext().expand(r.id), { code: 'STALE' })
  assert.throws(() => ctx.compact('bad', { maxTokens: 20 }), { code: 'BUDGET' })
  assert.throws(() => ctx.compact('bad', { kind: 'other' }), { code: 'REQUEST' })
  assert.throws(() => ctx.compact('🌐'.repeat(262145)), { code: 'CONTEXT' })
  assert.equal(ctx.expand(r.id), 'first')
  const next = ctx.compact('first')
  assert.notEqual(next.id, r.id)
  assert.throws(() => ctx.expand(r.id), { code: 'STALE' })
  ctx.clear()
  assert.throws(() => ctx.expand(next.id), { code: 'STALE' })
})

test('custom token meter charges the entire formatted response', () => {
  const ctx = createToolContext({ encoding: Buffer.byteLength })
  const out = ctx.compact('word 🌐\n'.repeat(500), { maxTokens: 104 })
  assert.equal(out.tokens, Buffer.byteLength(out.text))
  assert.ok(out.tokens <= 104)
  assert.ok(out.text.includes('🌐'))
})

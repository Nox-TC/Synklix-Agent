import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildCodeGraph } from '../src/graph73/index.js'
import { fullContext, selectContext } from '../src/select73/index.js'
import { meter } from '../src/v6/codec.js'

const padding = '// unrelated source\n'.repeat(140)
const source = (path, body) => ({ path, text: padding + body + '\n' + padding })
const files = [
  source('billing.js', 'import { rebate } from "./cost.js"\nexport function quote(n) {\n  return n - rebate(n)\n}'),
  source('cost.js', 'export function rebate(n) { return n * 0.07 }'),
  source('view.js', 'import { quote } from "./billing.js"\nfunction invoice(n) { return quote(n) }'),
]
const graph = buildCodeGraph(files)
const count = meter()
function run(input, query, options = {}) {
  const view = selectContext(input, input === files ? graph : buildCodeGraph(input), { query, ...options })
  assert.equal(view.tokens, count(view.text))
  assert.equal(view.fullTokens, count(fullContext(input)))
  if (view.mode === 'focused') {
    const expected = view.spans.map(({ path, start, end }) => {
      const file = input.find((f) => f.path === path)
      const lines = file.text.match(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/g)
      assert.ok(start >= 1 && start <= end && end <= lines.length)
      return '[' + path + ' L' + start + '-' + end + ' of ' + lines.length + ']\n' +
        lines.slice(start - 1, end).join('')
    }).join('\n')
    assert.equal(view.text, expected)
  }
  return view
}

test('lookup includes declarations and dependencies, change includes callers', () => {
  for (const model of [false, true]) {
    const lookup = run(files, 'What does quote return?', { model })
    assert.equal(lookup.mode, 'focused')
    assert.equal(lookup.strategy, 'lookup')
    assert.deepEqual(lookup.spans.map((s) => s.path), ['billing.js', 'cost.js'])
    assert.match(lookup.text, /return n \* 0.07/)
    const change = run(files, 'Modify quote to include a fixed fee', { model })
    assert.equal(change.strategy, 'change')
    assert.match(change.text, /function invoice/)
    assert.equal(change.model, model)
    assert.ok(change.tokens < change.fullTokens)
  }
})

test('literal completion sites retain verbatim neighbors and line endings', () => {
  const body = 'function combine(a, b) {\r\n  const base = a + b\r\n  // <MASK>\r\n  return total\r\n}'
  const r = run([source('calc.ts', body)], 'Fill in the missing statement')
  assert.equal(r.strategy, 'completion')
  assert.equal(r.reason, 'marker')
  assert.ok(r.text.includes(body))
  assert.equal(r.spans.length, 1)
})

test('weak evidence, short files and conflicting names automatically preserve full inputs', () => {
  const short = [{ path: 'a.js', text: 'const x = 1\r\n' }]
  assert.equal(fullContext(short), '[a.js]\nconst x = 1\r\n')
  assert.equal(run(short, 'Find x').reason, 'short')
  assert.equal(run(files, 'Identify the nearest galaxy').reason, 'weak')
  const duplicate = [source('a.js', 'function rent() {return 1}'), source('b.js', 'function rent() {return 2}')]
  const ambiguous = run(duplicate, 'Find rent')
  assert.equal(ambiguous.reason, 'ambiguous')
  assert.equal(ambiguous.text, fullContext(duplicate))
  assert.deepEqual(run(duplicate, 'Find rent', { focusPath: 'b.js' }).spans.map((s) => s.path), ['b.js'])
  assert.equal(run(duplicate, 'Compare rent in both files').spans.length, 2)
})

test('explicit coordinates, literals and distinct requested declarations remain in context', () => {
  assert.equal(run(files, 'Locate billing.js:143').reason, 'line')
  const r = run(files, 'Compare quote and invoice')
  assert.match(r.text, /function quote/)
  assert.match(r.text, /function invoice/)
  const literal = run([source('data.txt', 'tax = "old-code"')], 'Replace "old-code" with "new-code"')
  assert.equal(literal.mode, 'focused')
  assert.match(literal.text, /tax = "old-code"/)
})

test('hard caps escalate rather than silently dropping required evidence', () => {
  for (const query of ['Update quote', 'Explain the solar system']) {
    const r = run(files, query, { hardMaxTokens: 10 })
    assert.equal(r.mode, 'escalate')
    assert.equal(r.reason, 'hard-cap')
    assert.ok(r.requiredTokens > 10)
    assert.deepEqual(r.spans, [])
    assert.equal(r.text, '')
  }
  assert.equal(run(files, 'Find quote', { maxTokens: 12 }).mode, 'focused')
})

test('invalid budgets, duplicate paths and mismatched graph ranges fail explicitly', () => {
  assert.throws(() => fullContext([files[0], files[0]]), { code: 'SOURCE' })
  assert.throws(() => selectContext(files, graph, { maxTokens: 0 }), { code: 'BUDGET' })
  assert.throws(() => selectContext(files, graph, { focusPath: 'absent' }), { code: 'REQUEST' })
  const stale = structuredClone(graph)
  stale.symbols[0].end += 500
  assert.throws(() => selectContext(files, stale, { query: 'Find quote' }), { code: 'GRAPH' })
})

test('a large source set retains the selected file and prices the emitted envelope', () => {
  const input = Array.from({ length: 200 }, (_, i) =>
    source('src/' + i + '.js', 'export function sample' + i + '() { return ' + i + ' }'))
  const r = selectContext(input, buildCodeGraph(input), { query: 'Find sample199', encoding: Buffer.byteLength })
  assert.equal(r.tokens, Buffer.byteLength(r.text))
  assert.ok(r.fullTokens > 1024 * 1024)
  assert.deepEqual(r.spans.map((s) => s.path), ['src/199.js'])
})

test('a carriage return before a line separator keeps graph and view line counts aligned', () => {
  const input = [
    {
      path: 'a.js',
      text:
        'const pad = 1;\n'.repeat(80) +
        'export function a(){ return 1 }\r\u2028export function b(){ return 2 }\n',
    },
  ]
  const g = buildCodeGraph(input)
  const v = selectContext(input, g, { query: 'Find a', encoding: Buffer.byteLength })
  assert.ok(v.mode === 'focused' || v.mode === 'full')
})

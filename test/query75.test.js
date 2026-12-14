import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCodeGraph } from '../src/graph73/index.js'
import { interpretQuery, dependencyView } from '../src/query75/index.js'
import { lineMap, render } from '../src/compiler74/transport.js'

const files = [
  { path: 'src/lines.ts', text: [
    'function gaps(a:number, b:number){',
    '  return a - b',
    '}',
    'export function freshLines(a:number, b:number){',
    '  return gaps(a,b)',
    '}',
  ].join('\r\n') },
  { path: 'src/transfer.ts', text: 'import {freshLines} from "./lines"\nexport const sendFresh = ()=>freshLines(3,2)' },
  { path: 'src/api.ts', text: 'import {sendFresh} from "./transfer"\nexport const nextReply = ()=>sendFresh()' },
  { path: 'src/other.py', text: 'EXCLUDED = 3\nclass Local:\n    def save(self): return "local flag"' },
  { path: 'src/store.py', text: 'class Remote:\n    def save(self): return "remote flag"' },
]
const graph = buildCodeGraph(files)
const interpret = (q, opts) => interpretQuery(q, graph, opts)
const view = (q, opts) => dependencyView(files, graph, { query: q, encoding: (s) => s.length, ...opts })

test('exact mixed-case symbols win over incidental prose and include the implementation helper', () => {
  const q = 'Where is freshLines defined? How are already delivered ranges excluded before the next read?'
  const result = interpret(q)
  assert.equal(result.query, q)
  assert.equal(result.kind, 'lookup')
  assert.deepEqual(result.seeds, ['src/lines.ts#freshLines'])
  assert.match(result.refined, /^freshLines\b/)
  const selected = view(q)
  assert.match(selected.text, /return a - b/)
  assert.match(selected.text, /return gaps/)
  assert.equal(selected.text, render(lineMap(files), selected.spans))
  assert.equal(selected.text.includes('EXCLUDED'), false)
})

test('normalizes natural phrases, quoted names, a transposition and source coordinates', () => {
  for (const q of ['Please show the fresh lines.', 'where is frehsLines?', 'Find "freshLines()"', 'lines.ts:5'])
    assert.equal(interpret(q).focusId, 'src/lines.ts#freshLines', q)
  assert.equal(interpret('Locate Local.save').focusId, 'src/other.py#Local.save')
  assert.equal(interpret('Please fix freshLines').kind, 'change')
  assert.equal(interpret('Fill in the missing line in freshLines').kind, 'completion')
  assert.equal(view('Fill in the missing line in freshLines'), null)
})

test('ambiguity, missing references and tiny budgets decline instead of guessing', () => {
  assert.equal(interpret('where is save defined?').ambiguous, true)
  assert.equal(view('save'), null)
  assert.equal(view('save', { focusPath: 'src/store.py' }).focusId, 'src/store.py#Remote.save')
  assert.equal(view('Which method contains "remote flag"?').focusId, 'src/store.py#Remote.save')
  assert.equal(view('Unrelated question'), null)
  assert.equal(view('freshLines', { maxTokens: 2 }), null)
  assert.throws(() => view('freshLines', { maxTokens: -1 }), { code: 'BUDGET' })
  assert.throws(() => interpret('x'.repeat(4097)), { code: 'REQUEST' })
})

test('walks linked callers and paths, with bounded exact rendering', () => {
  const incoming = view('Who calls freshLines?')
  assert.ok(incoming.symbols.includes('src/transfer.ts#sendFresh'))
  assert.ok(!incoming.symbols.includes('src/lines.ts#gaps'))
  const chain = view('trace nextReply to freshLines across files', { maxTokens: 320 })
  assert.equal(new Set(chain.spans.map((s) => s.path)).size, 3)
  assert.equal(chain.tokens, chain.text.length)
  assert.ok(chain.tokens <= 320)
  for (const label of ['nextReply', 'sendFresh', 'freshLines']) assert.ok(chain.text.includes(label))
})

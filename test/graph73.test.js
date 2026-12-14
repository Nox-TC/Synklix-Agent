import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCodeGraph } from '../src/graph73/index.js'

function graph(files) {
  const g = buildCodeGraph(Object.entries(files).map(([path, text]) => ({ path, text })))
  assert.deepEqual(g.diagnostics, [])
  const ids = new Set(g.symbols.map((s) => s.id))
  assert.equal(ids.size, g.symbols.length)
  for (const e of g.edges) assert.ok(ids.has(e.from) && ids.has(e.to))
  for (const e of g.unresolved) assert.ok(e.candidates.every((id) => ids.has(id)))
  return g
}
const edge = (g, from, kind, to) => g.edges.find((e) => e.kind === kind && e.from === from && e.to === to)

test('type checker connects reexports, alias imports, class methods and typed instances', () => {
  const g = graph({
    'cost/base.ts': 'export class Rate {\n  price(x:number){ return x * 2 }\n}\nexport const tax = (x:number) => x + 3',
    'cost/index.ts': 'export {Rate, tax as add} from "./base.js"',
    'main.ts': [
      'import { Rate, add as fee } from "./cost"',
      'class Bill extends Rate {',
      '  compute(x:number) {',
      '    return fee(this.price(x))',
      '  }',
      '}',
      'function invoke(b:Bill) { return b.compute(3) }',
    ].join('\n'),
  })
  const compute = g.symbols.find((s) => s.id === 'main.ts#Bill.compute')
  assert.deepEqual([compute.start, compute.end, compute.column, compute.parent], [3, 5, 3, 'main.ts#Bill'])
  assert.ok(edge(g, 'main.ts#<module>', 'import', 'cost/index.ts#<module>'))
  assert.ok(edge(g, 'main.ts#Bill', 'extends', 'cost/base.ts#Rate'))
  assert.ok(edge(g, 'main.ts#Bill', 'contains', compute.id))
  assert.ok(edge(g, compute.id, 'call', 'cost/base.ts#Rate.price'))
  const hit = edge(g, compute.id, 'call', 'cost/base.ts#tax')
  assert.deepEqual([hit.name, hit.line, hit.column], ['fee', 4, 12])
  assert.ok(edge(g, 'main.ts#invoke', 'call', compute.id))
  assert.ok(edge(g, 'main.ts#invoke', 'reference', 'main.ts#Bill'))
})

test('CommonJS, JS arrow functions, shadowing and ambiguity preserve lexical ownership', () => {
  const g = graph({
    'helper.js': 'function price(x){return x}; module.exports={price}',
    'more.js': 'export const price=x=>x+1',
    'app.js': [
      'const { price } = require("./helper")',
      'export const simple = x => price(x)',
      'export function shadow(price, x) { return price(x) }',
      'export function dynamic(obj) { return obj.price(3) }',
    ].join('\n'),
  })
  assert.ok(edge(g, 'app.js#simple', 'call', 'helper.js#price'))
  for (const id of ['app.js#shadow', 'app.js#dynamic']) {
    assert.ok(!g.edges.some((e) => e.from === id && e.kind === 'call'))
    const miss = g.unresolved.find((e) => e.from === id)
    assert.deepEqual(miss.candidates.sort(), ['helper.js#price', 'more.js#price'])
  }
})

test('Python relative and namespace imports, inheritance, annotated fields and nested scopes', () => {
  const g = graph({
    'pkg/base.py': 'class Base:\n    def cost(self, x): return 2*x\n\ndef tax(x): return x+3',
    'pkg/invoice.py': [
      'from .base import Base, tax as fee',
      'import pkg.base',
      'class Bill(Base):',
      '    def __init__(self, base: Base): self.base = base',
      '    @decorator',
      '    def total(self, x):',
      '        return fee(self.base.cost(x))',
      '    def rate(self): return self.cost(3)',
      'def run():',
      '    item = Bill(Base())',
      '    def inner(): return pkg.base.tax(item.total(1))',
      '    return inner()',
    ].join('\n'),
  })
  const owner = 'pkg/invoice.py#Bill'
  const method = g.symbols.find((s) => s.id === owner + '.total')
  assert.deepEqual([method.start, method.end, method.column, method.kind], [5, 7, 5, 'method'])
  assert.ok(edge(g, owner, 'extends', 'pkg/base.py#Base'))
  assert.ok(edge(g, method.id, 'call', 'pkg/base.py#tax'))
  assert.ok(edge(g, method.id, 'call', 'pkg/base.py#Base.cost'))
  assert.ok(edge(g, owner + '.rate', 'call', 'pkg/base.py#Base.cost'))
  assert.ok(edge(g, 'pkg/invoice.py#run.inner', 'call', 'pkg/base.py#tax'))
  assert.ok(edge(g, 'pkg/invoice.py#run.inner', 'call', method.id))
  assert.ok(edge(g, 'pkg/invoice.py#run', 'call', 'pkg/invoice.py#run.inner'))
  assert.equal(g.edges.filter((e) => e.kind === 'import').length, 2)
})

test('Python and JS use UTF-16 columns and keep dynamic calls unresolved across languages', () => {
  const g = graph({
    'math.py': 'def fee(): return 1\r\ndef ok(): return "🙂" and fee()\r\ndef uncertain(fee): return fee()',
    'math.js': 'export const fee=()=>1; function ok(){ return "🙂" && fee() }',
  })
  assert.equal(edge(g, 'math.py#ok', 'call', 'math.py#fee').column, 'def ok(): return "🙂" and '.length + 1)
  assert.equal(edge(g, 'math.js#ok', 'call', 'math.js#fee').column,
    'export const fee=()=>1; function ok(){ return "🙂" && '.length + 1)
  assert.deepEqual(g.unresolved.find((e) => e.from === 'math.py#uncertain').candidates, ['math.py#fee'])
})

test('malformed files are isolated, imports remain virtual, and file input is validated', () => {
  const files = [
    { path: 'bad.ts', text: 'export function broken( {' },
    { path: 'bad.py', text: 'def broken(' },
    { path: 'good.ts', text: 'import x from "node:fs"; throw Error("not executed"); export const ok=()=>x()' },
    { path: 'good.py', text: 'raise Exception("not executed")\ndef okay(): return True' },
  ]
  const g = buildCodeGraph(files)
  assert.deepEqual(g.diagnostics.map((d) => d.code), ['SYNTAX', 'SYNTAX'])
  assert.deepEqual(g.symbols.filter((s) => s.kind === 'function').map((s) => s.name), ['ok', 'okay'])
  assert.ok(g.unresolved.some((e) => e.name === 'node:fs'))
  assert.throws(() => buildCodeGraph([files[0], files[0]]), { code: 'GRAPH' })
  for (const item of [null, { path: '../x.py', text: 'x' }, { path: 'x.js', text: [] }])
    assert.throws(() => buildCodeGraph([item]), { code: 'GRAPH' })
})

test('deep expression nesting becomes a bounded fault instead of a stack overflow', () => {
  const files = [{ path: 'deep.ts', text: 'export const x = ' + 'a.'.repeat(5000) + 'b' }]
  assert.throws(() => buildCodeGraph(files), { code: 'LIMIT' })
})

test('repeated Python imports keep the shared package binding', () => {
  const g = buildCodeGraph([
    { path: 'pkg/mod1.py', text: 'def a():\n    return 1\n' },
    { path: 'pkg/mod2.py', text: 'def b():\n    return 2\n' },
    { path: 'use.py', text: 'import pkg.mod1\nimport pkg.mod2\n\ndef f():\n    return pkg.mod1.a()\n' },
  ])
  assert.ok(g.edges.some((e) => e.kind === 'call' && e.from === 'use.py#f' && e.to === 'pkg/mod1.py#a'))
})

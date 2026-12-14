import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCodeGraph } from '../src/graph73/index.js'
import { callChains, enrichGraph, rankGraph } from '../src/links74/index.js'

const files = [
  { path: 'a.ts', text: 'export function scale(x:number){return x*2}' },
  { path: 'b.ts', text: 'import {scale} from "./a"; export function unit(x:number){return scale(scale(x))}' },
  { path: 'c.ts', text: 'import {unit} from "./b"; export function run(x:number){return unit(x)}' },
  { path: 'd.ts', text: 'export function run(x:string){return x}' },
]
const graph = buildCodeGraph(files)

test('personalized walks preserve probability and propagate score against the call direction', () => {
  const focusId = 'a.ts#scale'
  const out = rankGraph(graph, { focusId, includeCallers: false })
  const both = rankGraph(graph, { focusId })
  assert.equal(out.find((s) => s.id === 'b.ts#unit').score, 0)
  assert.ok(both.find((s) => s.id === 'b.ts#unit').score > 0)
  assert.ok(both.find((s) => s.id === 'c.ts#run').score > 0)
  assert.equal(both.find((s) => s.id === 'd.ts#run').score, 0)
  assert.ok(Math.abs(1 - both.reduce((sum, s) => sum + s.score, 0)) < 1e-10)
  assert.deepEqual(both, rankGraph(graph, { focusId }))
  assert.equal(rankGraph(graph, { query: 'unit', damping: 0 })[0].id, 'b.ts#unit')
  assert.equal(rankGraph(graph, { focusPath: 'c.ts', focusLine: 1, damping: 0 })[0].id, 'c.ts#run')
  assert.deepEqual(rankGraph({ symbols: [], edges: [] }), [])
  assert.throws(() => rankGraph(graph, { damping: 1 }), { code: 'LINKS' })
})

test('cross-module paths preserve caller order and source sites, stop at depth and close cycles', () => {
  const path = ['c.ts#run', 'b.ts#unit', 'a.ts#scale']
  const result = callChains(graph, { id: path[2], direction: 'callers' })
  assert.equal(result.length, 1)
  assert.deepEqual(result[0].ids, path)
  assert.deepEqual(result[0].edges.map((e) => [e.from, e.to]), [[path[0], path[1]], [path[1], path[2]]])
  assert.equal(callChains(graph, { id: path[0], depth: 1 })[0].truncated, true)
  assert.equal(callChains(graph, { id: path[1] }).length, 2)
  const recursive = buildCodeGraph([{ path: 'loop.py', text: 'def a(): return b()\ndef b(): return a()' }])
  const [chain] = callChains(recursive, { id: 'loop.py#a', direction: 'callees' })
  assert.deepEqual(chain.ids, ['loop.py#a', 'loop.py#b', 'loop.py#a'])
  assert.equal(chain.cycle, true)
  assert.throws(() => callChains(graph, { id: 'missing' }), { code: 'LINKS' })
})

// Minimal stdio peer. The separate benchmark exercises unmodified TS and
// Python language servers when explicit host paths are provided.
const server = String.raw`
const send = (packet) => {
  const body = JSON.stringify({jsonrpc:'2.0',...packet})
  process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n')
  process.stdout.write('\r\n' + body)
}
let input = Buffer.alloc(0), root, denied = false
process.stdin.on('data', chunk => {
  input = Buffer.concat([input,chunk])
  while(input.length) {
    const header = input.indexOf('\r\n\r\n')
    if(header < 0) return
    const n = Number(input.toString('ascii', 16, header))
    if(input.length < header+4+n) return
    const {id,method,params,result} = JSON.parse(input.toString('utf8',header+4,header+4+n))
    input = input.subarray(header+4+n)
    if(method === 'initialize') {
      root = params.rootUri
      send({id:900,method:'workspace/applyEdit',params:{}})
      send({id,result:{capabilities:{definitionProvider:true}}})
    } else if(id === 900) denied = result.applied === false
    else if(method === 'textDocument/definition') {
      const uri = process.argv[1] === 'external' ? 'file:///other.ts' : root + '/lib.ts'
      const loc = {uri,range:{start:{line:0,character:16}}}
      send({id,result:denied ? [loc] : []})
    } else if(method === 'shutdown') send({id,result:null})
    else if(method === 'exit') process.exit(0)
  }
})
`

test('read-only stdio attaches a unique staged definition and rejects out-of-snapshot locations', async () => {
  const files = [
    { path: 'lib.ts', text: 'export function price(){return 2}' },
    { path: 'use.ts', text: 'export function use(obj:any){return obj.price()}' },
  ]
  const base = buildCodeGraph(files)
  const config = { command: process.execPath, language: 'typescript', files, args: ['-e', server] }
  const graph = await enrichGraph(base, config)
  assert.equal(graph.lsp.resolved, 1)
  assert.equal(graph.unresolved.length, 0)
  assert.equal(base.unresolved.length, 1)
  assert.equal(graph.edges.find((e) => e.source === 'lsp').to, 'lib.ts#price')
  const foreign = await enrichGraph(base, { ...config, args: ['-e', server, 'external'] })
  assert.equal(foreign.lsp.misses, 1)
  assert.deepEqual(foreign.unresolved, base.unresolved)
})

test('invalid server configuration, timeouts and malformed frames fail without mutating static links', async () => {
  const snapshot = structuredClone(graph)
  const config = { files, language: 'typescript', command: process.execPath }
  for (const opts of [
    { command: 'server' },
    { files: [{ path: '../outside.ts', text: '' }] },
    { args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 100 },
    { args: ['-e', 'console.log("broken\\r\\n\\r\\n")'] },
  ]) await assert.rejects(enrichGraph(graph, { ...config, ...opts }), { code: 'LSP' })
  assert.deepEqual(graph, snapshot)
})

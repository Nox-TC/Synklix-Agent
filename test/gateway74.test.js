import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { createResultVault } from '../src/gateway74/index.js'
import { meter } from '../src/v6/codec.js'

const fixture = `
import {createInterface} from 'node:readline'
const send = (o) => console.log(JSON.stringify({jsonrpc:'2.0',...o}))
const tool = (name, annotations={readOnlyHint:true}) => ({
  name, annotations,
  inputSchema:{type:'object',properties:{x:{type:'string',enum:['a','b']}}}
})
const tools = [tool('safe'),tool('unknown',{}),tool('write',{readOnlyHint:false}),
  tool('conflict',{readOnlyHint:true,destructiveHint:true}),tool('wait'),
  tool('bad'),tool('large'),tool('failure'),tool('mixed'),tool('refresh'),tool('hang'),
  tool('rpc_error'),tool('structured'),{...tool('schema'),outputSchema:{type:'object'}}]
let waiting
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line)
  if (method === 'notifications/cancelled') {
    send({id:waiting,result:{content:[{type:'text',text:'late reply'}]}})
    continue
  }
  if(id===undefined) continue
  if(method==='initialize') {
    if(Object.keys(params.capabilities).length) process.exit(1)
    send({id,result:{protocolVersion:params.protocolVersion,serverInfo:{name:'fixture',version:'1'},
      capabilities:{tools:{listChanged:true},resources:{},prompts:{}},instructions:'trusted fixture'}})
    continue
  }
  if(method==='tools/list') {
    send({id,result:params?.cursor==='next'?{tools:[tool('more')]}:{tools,nextCursor:'next',_meta:{stamp:17}}})
    continue
  }
  if(method==='ping') { send({id,result:{}});continue }
  const name=params.name
  if(['write','conflict'].includes(name)) process.exit(4)
  if(name==='hang') continue
  if(name==='bad') { console.log('invalid PRIVATE_UPSTREAM_DETAIL');continue }
  if(name==='large') { console.log('x'.repeat(1048577));continue }
  if(name==='rpc_error') { send({id,error:{code:-32602,message:'PRIVATE_UPSTREAM_DETAIL'}});continue }
  if(name==='refresh') send({method:'notifications/tools/list_changed'})
  if(name==='wait') {
    waiting=id
    send({method:'notifications/progress',params:{progressToken:'pt',progress:1}})
    continue
  }
  const text = name==='safe'?JSON.stringify(params):'raw '.repeat(400)
  const result={content:[{type:'text',text,annotations:{priority:1}}],_meta:{revision:7}}
  if(name==='failure')result.isError=true
  if(name==='structured')result.structuredContent={value:7}
  if(name==='mixed')result.content.push({type:'image',mimeType:'image/png',data:'AA=='})
  send({id,result})
}
`
const upstream = ['--', process.execPath, '--input-type=module', '-e', fixture]
const req = (id, method, params) => ({ jsonrpc: '2.0', id, method, params })
const call = (id, name, args) => req(id, 'tools/call', { name, arguments: args })
const hello = [
  req(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: { sampling: {} } }),
  req(undefined, 'notifications/initialized'),
  req(2, 'tools/list'),
]
const encode = (r) => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n'
function run(messages, args = upstream, expectedStatus = 0) {
  const result = spawnSync(process.execPath, ['gateway.js', '--max-tokens=96', ...args], {
    input: messages.map(encode).join(''), encoding: 'utf8', timeout: 30000, maxBuffer: 2097152,
  })
  assert.equal(result.status, expectedStatus, result.stderr)
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_UPSTREAM_DETAIL/)
  return result.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

async function interactive(t, args) {
  const child = spawn(process.execPath, ['gateway.js', '--max-tokens=96', ...args])
  const closed = once(child, 'close')
  t.after(() => { if (child.exitCode === null) child.kill() })
  const stream = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const send = (msg) => child.stdin.write(encode(msg))
  const next = async () => JSON.parse((await stream.next()).value)
  for (const msg of hello) send(msg)
  assert.equal((await next()).id, 1)
  assert.equal((await next()).id, 2)
  return { send, next, close: async () => { child.stdin.end(); assert.equal((await closed)[0], 0) } }
}

test('stdio demo compacts a real call and retrieves an exact range and literal search', { timeout: 30000 }, async (t) => {
  const client = await interactive(t, ['--demo'])
  client.send(call(3, 'demo_logs'))
  const text = (await client.next()).result.content[0].text
  assert.match(text, /ERROR queue timeout in task 412/)
  assert.ok(meter()(text) <= 96)
  const id = /expand=(\w+)/.exec(text)[1]
  client.send(call(4, 'synklix_retrieve', { id, start: 5, end: 6 }))
  assert.equal((await client.next()).result.content[0].text, 'INFO sample 4\nINFO sample 5\n')
  client.send(call(5, 'synklix_retrieve', { id, query: 'tImEoUt' }))
  assert.match((await client.next()).result.content[0].text, /L413 ERROR queue timeout/)
  client.send(call(6, 'synklix_retrieve', { id, start: '1' }))
  assert.equal((await client.next()).result.isError, true)
  await client.close()
})

test('filters discovery, preserves page state and schema, rejects unlisted and unsafe tools', () => {
  const [init, list, hidden, page, write, conflict, unavailable, result] = run([
    ...hello, call(3, 'more'), req('page', 'tools/list', { cursor: 'next' }),
    call(4, 'write'), call(5, 'conflict'), req(6, 'resources/read', { uri: 'example' }),
    call('ok', 'safe', { x: 'a' }),
  ])
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: true } })
  assert.equal(init.result.instructions, 'trusted fixture')
  assert.equal(list.result.nextCursor, 'next')
  assert.equal(list.result._meta.stamp, 17)
  const names = list.result.tools.map((x) => x.name)
  for (const name of ['write', 'unknown', 'conflict']) assert.ok(!names.includes(name))
  assert.deepEqual(list.result.tools[0].inputSchema.properties.x.enum, ['a', 'b'])
  assert.deepEqual(page.result.tools.map((t) => t.name), ['more'])
  for (const denied of [hidden, write, conflict, unavailable]) assert.ok(denied.error)
  assert.equal(result.id, 'ok')
  assert.deepEqual(JSON.parse(result.result.content[0].text), { name: 'safe', arguments: { x: 'a' } })
  assert.equal(result.result._meta.revision, 7)
})

test('host assertions cover only missing annotations and structured, mixed and error replies stay intact', () => {
  const [, list, failed, structured, schema, mixed, rpc] = run([
    ...hello, ...['failure', 'structured', 'schema', 'mixed', 'rpc_error'].map((name, i) => call(3 + i, name)),
  ], ['--read-only=unknown,write,conflict', ...upstream])
  const names = list.result.tools.map((t) => t.name)
  assert.ok(names.includes('unknown') && !names.includes('write') && !names.includes('conflict'))
  assert.equal(failed.result.isError, true)
  assert.equal(structured.result.structuredContent.value, 7)
  assert.equal(mixed.result.content[1].type, 'image')
  assert.equal(rpc.error.code, -32602)
  for (const row of [failed, structured, schema, mixed]) assert.equal(row.result.content[0].text, 'raw '.repeat(400))
})

test('tool changes invalidate active results and authorization until the next list', () => {
  const [, , notice, expired, blocked, list, ok] = run([
    ...hello, call(3, 'refresh'), call(4, 'safe'), req(5, 'tools/list'), call(6, 'safe'),
  ])
  assert.equal(notice.method, 'notifications/tools/list_changed')
  assert.ok(expired.error && blocked.error)
  assert.ok(list.result.tools && ok.result.content)
})

test('progress and cancellation do not conflate late replies with the next request', { timeout: 30000 }, async (t) => {
  const c = await interactive(t, upstream)
  c.send(call(3, 'wait'))
  assert.equal((await c.next()).params.progressToken, 'pt')
  c.send(req(undefined, 'notifications/cancelled', { requestId: 3 }))
  c.send(call(4, 'safe'))
  assert.equal((await c.next()).id, 4)
  await c.close()
})

test('bad client frames recover, malformed and oversized upstream frames or timeouts fail closed', () => {
  const [parse, limit, ping] = run(['{', 'a'.repeat(1048577), req(0, 'ping')])
  assert.equal(parse.error.code, -32700)
  assert.equal(limit.error.code, -32600)
  assert.deepEqual(ping.result, {})
  for (const name of ['bad', 'large', 'hang']) {
    const out = run([...hello, call(3, name)], name === 'hang' ? ['--timeout-ms=1500', ...upstream] : upstream, 1)
    assert.equal(out.at(-1).error.code, -32000)
  }
  run([], ['--unknown', ...upstream], 1)
})

test('vault keeps only compressed results and rejects stale IDs, invalid ranges and extra options', () => {
  const vault = createResultVault({ capacity: 1, maxTokens: 96 })
  const input = 'alpha\r\nbeta\r\n'.repeat(300)
  const first = vault.compact('read_file', {}, input)
  assert.equal(vault.compact('small', {}, 'ok').exact, true)
  assert.equal(vault.retrieve({ id: first.id }), input)
  assert.equal(vault.retrieve({ id: first.id, start: 2, end: 2 }), 'beta\r\n')
  assert.match(vault.retrieve({ id: first.id, query: 'beta', start: 5, end: 15, limit: 1 }), /matches=5 shown=1/)
  assert.throws(() => vault.retrieve({ id: first.id, end: 601 }), { code: 'RANGE' })
  assert.throws(() => vault.retrieve({ id: first.id, path: 'input.txt' }), { code: 'REQUEST' })
  const second = vault.compact('read_file', {}, input)
  assert.throws(() => vault.retrieve({ id: first.id }), { code: 'STALE' })
  vault.clear()
  assert.throws(() => vault.retrieve({ id: second.id }), { code: 'STALE' })
})

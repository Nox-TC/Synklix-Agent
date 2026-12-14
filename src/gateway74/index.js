import { spawn } from 'node:child_process'
import { check, Fault } from '../core.js'
import { readFrames } from '../mcp/input.js'
import { createResultVault, retrievalTool } from './vault.js'
export { createResultVault, retrievalTool }

const maxFrame = 1048576
const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const validID = (id) => Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 256)
const toolName = (s) => typeof s === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(s)
const rpc = (id, result) => ({ jsonrpc: '2.0', id, result })
const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
const content = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError && { isError }) })
const valid = (condition) => check(condition, 'UPSTREAM', 'Invalid upstream response')

function write(stream, value) {
  const data = JSON.stringify(value)
  check(Buffer.byteLength(data) <= maxFrame, 'LIMIT', 'Frame too large')
  return new Promise((resolve, reject) => {
    stream.write(data + '\n', (e) => e ? reject(e) : resolve())
  })
}

function allowed(tool, assertions) {
  const a = tool.annotations
  if (a !== undefined && !object(a)) return false
  if (a?.destructiveHint !== undefined && a.destructiveHint !== false) return false
  return a?.readOnlyHint === true || (a?.readOnlyHint === undefined && assertions.has(tool.name))
}

// The upstream owns validation of its arbitrary input schemas. The gateway
// controls the RPC envelope, discovery state and which tools may be dispatched.
function session(vault, assertions, forward) {
  const known = new Map()
  const seen = new Set()
  let phase = 'new', cursor, generation = 0, listed = false
  function invalidate() {
    generation++
    known.clear()
    seen.clear()
    listed = false
    cursor = undefined
    vault.clear()
  }
  async function handle(request) {
    const { id, method, params = {} } = request
    const invalid = () => error(id, -32602, 'Invalid parameters or unavailable tool')
    if (!object(params)) return invalid()
    if (method === 'ping') return phase === 'ready' ? forward(request) : rpc(id, {})
    if (method === 'initialize' && phase === 'new') {
      if (typeof params.protocolVersion !== 'string') return invalid()
      // This gateway never offers client sampling, elicitation or root access.
      const reply = await forward({ ...request, params: { ...params, capabilities: {} } })
      if (reply.error) return reply
      const result = reply.result
      valid(object(result) && object(result.capabilities?.tools) && typeof result.protocolVersion === 'string')
      phase = 'initialized'
      const tools = result.capabilities.tools.listChanged === true ? { listChanged: true } : {}
      return rpc(id, { ...result, capabilities: { tools } })
    }
    if (id === undefined) {
      if (method === 'notifications/initialized' && phase === 'initialized') {
        await forward(request)
        phase = 'ready'
      }
      return
    }
    if (phase !== 'ready') return error(id, -32002, 'Initialize the gateway first')
    if (method === 'tools/list') {
      const first = params.cursor === undefined
      if (!first && (cursor === undefined || params.cursor !== cursor)) return invalid()
      if (first) {
        known.clear()
        seen.clear()
        cursor = undefined
        listed = false
      }
      const version = generation
      const reply = await forward(request)
      if (reply.error) return reply
      if (generation !== version) return error(id, -32001, 'Tool list changed. Request it again.')
      const result = reply.result
      valid(Array.isArray(result?.tools) && (result.nextCursor === undefined || typeof result.nextCursor === 'string'))
      const tools = []
      for (const t of result.tools) {
        valid(toolName(t?.name) && t.name !== retrievalTool.name && !seen.has(t.name) &&
          seen.size < 4096 && object(t.inputSchema) && t.inputSchema.type === 'object')
        seen.add(t.name)
        if (!allowed(t, assertions)) continue
        known.set(t.name, { structured: Object.hasOwn(t, 'outputSchema') })
        tools.push(t)
      }
      if (first) tools.push(retrievalTool)
      listed = true
      cursor = result.nextCursor
      return rpc(id, { ...result, tools })
    }
    if (method !== 'tools/call') return error(id, -32601, 'Method unavailable')
    const { name, arguments: args = {} } = params
    if (!listed || !object(args) || Object.keys(params).some((k) => !['name', 'arguments', '_meta'].includes(k)))
      return invalid()
    if (name === retrievalTool.name) {
      try {
        return rpc(id, content(vault.retrieve(args)))
      } catch (e) {
        return rpc(id, content(e instanceof Fault ? e.code + ' ' + e.message : 'Retrieval failed', true))
      }
    }
    const tool = known.get(name)
    if (!tool) return invalid()
    const version = generation
    const reply = await forward(request)
    if (reply.error) return reply
    if (version !== generation) return error(id, -32001, 'Tool list changed. Request it again.')
    const result = reply.result
    valid(Array.isArray(result?.content) && (result.isError === undefined || typeof result.isError === 'boolean'))
    const block = result.content[0]
    if (tool.structured || result.isError || Object.hasOwn(result, 'structuredContent') ||
        result.content.length !== 1 || block?.type !== 'text' || typeof block.text !== 'string')
      return reply
    let view
    try {
      view = vault.compact(name, args, block.text)
    } catch (e) {
      if (!(e instanceof Fault)) throw e
      return rpc(id, content('Cannot compact this result. Request a narrower source range.', true))
    }
    return view.exact ? reply : rpc(id, { ...result, content: [{ ...block, text: view.text }] })
  }
  return { handle, invalidate }
}

export async function runGateway({
  command, args = [], readOnly = [], maxTokens = 512, timeoutMs = 30000,
  input = process.stdin, output = process.stdout, signal, recorder,
} = {}) {
  check(typeof command === 'string' && command && Array.isArray(args) && args.every((v) => typeof v === 'string') &&
    Array.isArray(readOnly) && readOnly.every(toolName) &&
    Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 300000, 'CONFIG', 'Invalid gateway options')
  const vault = createResultVault({ maxTokens })
  const upstream = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], shell: false })
  const closed = new Promise((resolve) => upstream.once('close', resolve))
  let active, failed = false, closing = false
  const stop = () => {
    if (closing || failed) return
    failed = true
    active?.reject(new Error('Upstream unavailable'))
    input.destroy()
  }
  upstream.on('error', stop)
  upstream.stdin.on('error', stop)
  output.on('error', stop)
  signal?.addEventListener('abort', stop, { once: true })
  if (signal?.aborted) stop()
  const send = async (value) => {
    try {
      await write(output, value)
    } catch (e) {
      if (e.code !== 'LIMIT') throw e
      await write(output, error(value.id ?? null, -32003, 'Result too large. Request a narrower range.'))
      if (value.result?.tools) state.invalidate()
    }
  }
  async function forward(message) {
    if (message.id === undefined) return write(upstream.stdin, message)
    const result = new Promise((resolve, reject) => {
      active = { id: message.id, method: message.method, resolve, reject }
    })
    const timer = setTimeout(stop, timeoutMs)
    try {
      const [, response] = await Promise.all([write(upstream.stdin, message), result])
      return response
    } finally {
      clearTimeout(timer)
      active = undefined
    }
  }
  const state = session(vault, new Set(readOnly), forward)
  const retired = new Set()
  async function receive() {
    for await (const line of readFrames(upstream.stdout)) {
      valid(line !== null)
      const msg = JSON.parse(line)
      valid(object(msg) && msg.jsonrpc === '2.0')
      if (typeof msg.method === 'string') {
        if (msg.id !== undefined) {
          valid(validID(msg.id))
          await write(upstream.stdin, msg.method === 'ping' ? rpc(msg.id, {}) :
            error(msg.id, -32601, 'Client capability unavailable'))
        } else if (msg.method === 'notifications/tools/list_changed') {
          state.invalidate()
          await send(msg)
        } else if (msg.method === 'notifications/progress' && active) await send(msg)
        continue
      }
      if (retired.has(msg.id)) continue
      valid(active && msg.id === active.id && (Object.hasOwn(msg, 'result') !== Object.hasOwn(msg, 'error')))
      if (msg.error !== undefined) valid(object(msg.error) && Number.isInteger(msg.error.code))
      active.resolve(msg.error ? error(msg.id, msg.error.code, 'Upstream request failed') : msg)
    }
    stop()
  }
  const reader = receive().catch(stop)
  const pending = new Set()
  let queued = 0, chain = Promise.resolve()
  const cancelled = new Set()
  try {
    for await (const line of readFrames(input)) {
      if (failed) break
      if (line === null) {
        await send(error(null, -32600, 'Frame exceeds 1 MiB'))
        continue
      }
      let request
      try {
        request = JSON.parse(line)
      } catch {
        await send(error(null, -32700, 'Parse error'))
        continue
      }
      if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
          (request.id !== undefined && !validID(request.id))) {
        await send(error(null, -32600, 'Invalid request'))
        continue
      }
      const { id, method } = request
      if (id === undefined && method === 'notifications/cancelled') {
        const target = request.params?.requestId
        if (validID(target) && pending.has(target)) {
          if (active?.id === target) {
            if (retired.size >= 256 || active.method === 'initialize') continue
            retired.add(target)
            active.resolve(error(target, -32800, 'Cancelled'))
            await write(upstream.stdin, request)
          } else cancelled.add(target)
        }
        continue
      }
      if (id === undefined && method !== 'notifications/initialized') continue
      const size = Buffer.byteLength(line)
      if (pending.has(id) || retired.has(id) || pending.size >= 32 || queued + size > 4194304) {
        if (id !== undefined) await send(error(pending.has(id) ? null : id, -32600, 'Duplicate ID or queue full'))
        continue
      }
      pending.add(id)
      queued += size
      chain = chain.then(async () => {
        try {
          if (cancelled.delete(id)) return
          if (failed) throw new Error('Unavailable')
          let reply
          if (recorder && request.method === 'tools/call') {
            const op = request.params?.name === retrievalTool.name ? 'retrieve' : 'tool'
            await recorder.track({ op, params: request.params }, async () => {
              reply = await state.handle(request)
              const block = reply?.result?.content
              return {
                status: reply?.error || reply?.result?.isError ? 'failed' : 'completed',
                text: block?.length === 1 && block[0].type === 'text' ? block[0].text : undefined,
              }
            })
          } else reply = await state.handle(request)
          if (reply && id !== undefined && !retired.has(id)) await send(reply)
        } catch {
          stop()
          if (id !== undefined) await send(error(id, -32000, 'Gateway upstream unavailable'))
        } finally {
          pending.delete(id)
          queued -= size
        }
      }).catch(stop)
    }
  } catch {
    stop()
  } finally {
    await chain
    closing = true
    vault.clear()
    upstream.stdin.end()
    const kill = setTimeout(() => upstream.kill('SIGKILL'), 500)
    await closed
    clearTimeout(kill)
    await reader
    signal?.removeEventListener('abort', stop)
    output.off('error', stop)
  }
  check(!failed, 'GATEWAY', 'Gateway stopped')
}

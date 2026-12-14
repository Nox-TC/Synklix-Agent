import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { Fault, check } from '../core.js'

const failure = () => new Fault('LSP', 'Language server closed or returned an invalid response')
const max = 8 * 1024 * 1024

// One outstanding client request. Servers can interleave requests of their own.
// No executeCommand, workspace edits, telemetry or arbitrary callbacks.
export async function session({ command, args, home, workspace, timeoutMs }, work) {
  const child = spawn(command, args, {
    cwd: home, shell: false, windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      HOME: home, TMPDIR: home, XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home,
      PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      PYTHONNOUSERSITE: '1', PYTHONSAFEPATH: '1', LANG: 'en_US.UTF-8',
    },
  })
  let seq = 0, pending, ended = false, rejectSession
  const stop = new Promise((_, reject) => { rejectSession = reject })
  const fail = (e = failure()) => {
    ended = true
    rejectSession(e)
    pending?.reject(e)
  }
  const done = new Promise((resolve) => child.once('close', resolve))
  child.on('error', () => fail())
  child.on('close', () => fail())
  child.stdin.on('error', () => fail())
  child.stdout.on('error', () => fail())
  const timer = setTimeout(() => fail(new Fault('LSP', 'Language server timeout')), timeoutMs)
  const send = (packet) => {
    if (ended) throw failure()
    const body = JSON.stringify({ jsonrpc: '2.0', ...packet })
    const length = Buffer.byteLength(body)
    check(length <= max, 'LIMIT', 'Language server message too large')
    child.stdin.write('Content-Length: ' + length + '\r\n\r\n' + body)
  }
  const request = (method, params) => new Promise((resolve, reject) => {
    pending = { id: ++seq, resolve, reject }
    send({ id: seq, method, params })
  })
  const notify = (method, params) => send({ method, params })
  function receive(packet) {
    const { method, params, id } = packet
    if (id === undefined) return
    if (method) {
      let result = null
      if (method === 'workspace/configuration') {
        if (!Array.isArray(params?.items) || params.items.length > 1024) throw failure()
        result = params.items.map(() => ({}))
      } else if (method === 'workspace/workspaceFolders') result = [workspace]
      else if (method === 'workspace/applyEdit') result = { applied: false }
      else if (!['client/registerCapability', 'client/unregisterCapability', 'window/workDoneProgress/create'].includes(method))
        return send({ id, error: { code: -32601, message: 'Unsupported client request' } })
      return send({ id, result })
    }
    if (!pending || pending.id !== id) return
    const reply = pending
    pending = undefined
    if (packet.error) reply.reject(failure())
    else reply.resolve(packet.result)
  }

  let buffer = Buffer.alloc(65536), used = 0, length = -1, total = 0
  child.stdout.on('data', (data) => {
    if (ended) return
    try {
      total += data.length
      if (total > 32 * 1024 * 1024 || used + data.length > max + 1024 * 1024) throw failure()
      if (used + data.length > buffer.length) {
        const larger = Buffer.alloc(Math.max(buffer.length * 2, used + data.length))
        buffer.copy(larger, 0, 0, used)
        buffer = larger
      }
      data.copy(buffer, used)
      used += data.length
      let start = 0
      while (start < used) {
        if (length < 0) {
          const end = buffer.subarray(0, used).indexOf('\r\n\r\n', start)
          if (end < 0) {
            if (used - start > 8192) throw failure()
            break
          }
          if (end - start > 8192) throw failure()
          const header = buffer.toString('ascii', start, end)
          const fields = header.split('\r\n').filter((s) => /^Content-Length:/i.test(s))
          if (fields.length !== 1 || !/^Content-Length:\s*\d+$/i.test(fields[0])) throw failure()
          length = Number(fields[0].split(':')[1])
          if (length < 1 || length > max) throw failure()
          start = end + 4
        }
        if (used - start < length) break
        receive(JSON.parse(buffer.toString('utf8', start, start + length)))
        start += length
        length = -1
      }
      if (start) {
        buffer.copyWithin(0, start, used)
        used -= start
      }
    } catch { fail() }
  })
  try {
    return await Promise.race([stop, work(request, notify)])
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    if (!ended) await Promise.race([done, new Promise((r) => setTimeout(r, 200))])
    ended = true
    if (child.pid && process.platform !== 'win32') {
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    } else if (child.exitCode === null) child.kill('SIGKILL')
    await done
  }
}

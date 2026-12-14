import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { check, Fault } from '../core.js'
import { session } from './rpc.js'

const valid = (value) => check(value, 'LSP', 'Invalid language server configuration or graph')
const source = /\.(?:[cm]?[jt]s|[jt]sx|pyi?)$/i
function stage(files, language, root) {
  let total = 0
  const docs = new Map(), uris = new Map()
  for (const f of files) {
    valid(typeof f?.path === 'string' && typeof f.text === 'string')
    if (!source.test(f.path) || /\.pyi?$/i.test(f.path) !== (language === 'python')) continue
    const parts = f.path.split('/')
    valid(f.path.length <= 1024 && !/[\\:\x00-\x1f]/.test(f.path) &&
      parts.every((s) => s && !s.startsWith('.') && s !== 'node_modules') && !docs.has(f.path))
    const bytes = Buffer.byteLength(f.text)
    check(bytes <= 4 * 1024 * 1024 && (total += bytes) <= 16 * 1024 * 1024,
      'LIMIT', 'Language server workspace too large')
    const name = join(root, f.path)
    mkdirSync(dirname(name), { mode: 0o700, recursive: true })
    writeFileSync(name, f.text, { flag: 'wx', mode: 0o600 })
    const uri = pathToFileURL(name).href
    const languageId = language === 'python' ? language :
      (/\.[cm]?ts[x]?$/i.test(f.path) ? 'typescript' : 'javascript') + (/x$/i.test(f.path) ? 'react' : '')
    docs.set(f.path, { uri, languageId, text: f.text, version: 1 })
    uris.set(uri, f.path)
  }
  return { docs, uris }
}

// Require an exact in-workspace declaration token. A range inside an unrelated
// function body or a declaration outside the snapshot cannot close a call.
function definition(result, uris, docs, byFile) {
  const found = new Set()
  const records = Array.isArray(result) ? result : result ? [result] : []
  if (!records.length || records.length > 32) return
  for (const item of records) {
    const path = uris.get(item?.targetUri ?? item?.uri)
    const p = (item?.targetSelectionRange ?? item?.range)?.start
    if (!path || !Number.isSafeInteger(p?.line) || !Number.isSafeInteger(p?.character) ||
      p.line < 0 || p.character < 0) return
    // didOpen has already been sent. Cache offsets lazily for repeated targets.
    const doc = docs.get(path)
    if (!doc.starts) {
      doc.starts = [0]
      const breaks = doc.languageId === 'python' ? /\r\n?|\n/g : /\r\n?|[\n\u2028\u2029]/g
      for (const m of doc.text.matchAll(breaks)) doc.starts.push(m.index + m[0].length)
    }
    const start = doc.starts[p.line]
    if (start === undefined) return
    const line = doc.text.slice(start, doc.starts[p.line + 1])
    const token = line.slice(p.character).match(/^[\p{ID_Start}_$][\p{ID_Continue}$]*/u)?.[0]
    if (!token) return
    const matches = byFile.get(path)?.filter((s) => s.kind !== 'module' && s.name === token &&
      s.start <= p.line + 1 && s.end >= p.line + 1 &&
      (s.start === p.line + 1 ? s.column <= p.character + 1 :
        /^\s*(?:(?:export|default|async|abstract|public|private|static)\s+)*(?:(?:class|def|function)\s+)?$/.test(line.slice(0, p.character))))
    if (matches?.length !== 1) return
    found.add(matches[0].id)
  }
  if (found.size === 1) return [...found][0]
}

export async function enrichGraph(graph, options = {}) {
  valid(options && Array.isArray(graph?.symbols) && Array.isArray(graph?.edges) &&
    Array.isArray(graph?.unresolved) && graph.symbols.length <= 50000 &&
    graph.edges.length + graph.unresolved.length <= 200000)
  const { files, command, args = ['--stdio'], language, maxRequests = 80, timeoutMs = 15000 } = options
  valid(['typescript', 'javascript', 'python'].includes(language) && typeof command === 'string' &&
    isAbsolute(command) && Array.isArray(args) && args.length <= 20 &&
    [...args].every((v) => typeof v === 'string' && v.length <= 2048) &&
    Array.isArray(files) && files.length <= 8192 &&
    Number.isSafeInteger(maxRequests) && maxRequests > 0 && maxRequests <= 512 &&
    Number.isSafeInteger(timeoutMs) && timeoutMs >= 50 && timeoutMs <= 120000)
  let home
  try {
    const output = structuredClone(graph)
    const byFile = new Map()
    for (const s of output.symbols) {
      if (!byFile.has(s.path)) byFile.set(s.path, [])
      byFile.get(s.path).push(s)
    }
    home = mkdtempSync(join(realpathSync(tmpdir()), 'skx-lsp-'))
    const root = join(home, 'workspace')
    mkdirSync(root, { mode: 0o700 })
    const { docs, uris } = stage(files, language, root)
    const workspace = { uri: pathToFileURL(root).href, name: 'snapshot' }
    const stats = output.lsp = { language, requests: 0, resolved: 0, confirmed: 0, conflicts: 0, misses: 0 }
    const accepted = new Set()
    const eligible = (e) => docs.has(e.path) && ['call', 'extends', 'implements'].includes(e.kind) &&
      e.name !== '<dynamic>' && Number.isSafeInteger(e.line) && e.line > 0 &&
      Number.isSafeInteger(e.column) && e.column > 0
    const sites = [...output.unresolved.filter(eligible), ...output.edges.filter(eligible)].slice(0, maxRequests)
    if (!sites.length) return output
    await session({ command, args, home, workspace, timeoutMs }, async (request, notify) => {
      const init = await request('initialize', {
        processId: process.pid, rootUri: workspace.uri, workspaceFolders: [workspace],
        capabilities: {
          general: { positionEncodings: ['utf-16'] }, workspace: { configuration: true, applyEdit: false },
          textDocument: { definition: { linkSupport: true } },
        },
        initializationOptions: language === 'python' ? {} : {
          disableAutomaticTypingAcquisition: true,
          tsserver: { path: createRequire(import.meta.url).resolve('typescript/lib/tsserver.js') },
        },
      })
      valid(init?.capabilities?.definitionProvider && (init.capabilities.positionEncoding ?? 'utf-16') === 'utf-16')
      notify('initialized', {})
      for (const doc of docs.values()) notify('textDocument/didOpen', { textDocument: doc })
      for (const e of sites) {
        const result = await request('textDocument/definition', {
          textDocument: { uri: docs.get(e.path).uri },
          position: { line: e.line - 1, character: e.column - 1 },
        })
        stats.requests++
        const to = definition(result, uris, docs, byFile)
        if (!to) stats.misses++
        else if (e.to === to) {
          e.source = 'hybrid'
          stats.confirmed++
        } else if (e.to) stats.conflicts++
        else {
          const { candidates, ...site } = e
          output.edges.push({ ...site, to, source: 'lsp' })
          accepted.add(e)
          stats.resolved++
        }
      }
      await request('shutdown', null)
      notify('exit')
    })
    output.unresolved = output.unresolved.filter((e) => !accepted.has(e))
    return output
  } catch (e) {
    if (e instanceof Fault) throw e
    throw new Fault('LSP', 'Unable to analyze the private language server snapshot')
  } finally {
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 2 })
  }
}

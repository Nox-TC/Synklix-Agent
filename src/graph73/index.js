import { spawnSync } from 'node:child_process'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check } from '../core.js'
import { scripts } from './scripts.js'

const helper = fileURLToPath(new URL('./python.py', import.meta.url))
const limit = (ok) => check(ok, 'LIMIT', 'Code graph limit exceeded')
const language = (path) => /\.pyi?$/i.test(path) ? 'python'
  : /\.(?:[cm]?ts|tsx)$/i.test(path) ? 'typescript'
  : /\.(?:[cm]?js|jsx)$/i.test(path) ? 'javascript' : null

function python(files, graph) {
  const result = spawnSync('python3', ['-I', '-S', '-B', helper], {
    input: JSON.stringify(files), encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status === 2) limit(false)
  if (result.status !== 0) {
    for (const { path } of files) graph.diagnostics.push({ path, code: 'PARSER', message: 'Python AST unavailable' })
    return
  }
  const { declarations, links, diagnostics } = JSON.parse(result.stdout)
  const symbols = []
  for (const [path, owner, name, kind, start, end, column] of declarations) {
    const parent = owner === null ? graph.modules.get(path) : symbols[owner]
    symbols.push(graph.declare(parent, name, kind, start, end, column))
  }
  for (const [path, owner, target, kind, name, line, column] of links) {
    const from = owner === null ? graph.modules.get(path) : symbols[owner]
    const to = typeof target === 'string' ? graph.modules.get(target) : symbols[target]
    graph.link(from, to, kind, name, line, column)
  }
  graph.diagnostics.push(...diagnostics)
}

export function buildCodeGraph(files) {
  check(Array.isArray(files), 'GRAPH', 'Expected source files')
  limit(files.length <= 8192)
  const modules = new Map(), symbols = [], edges = [], unresolved = [], diagnostics = []
  const ids = new Set(), names = new Map(), pythonFiles = [], scriptFiles = []
  let bytes = 0
  for (const item of files) {
    const { path, text } = item ?? {}
    check(typeof path === 'string' && path.length <= 1024 && path.isWellFormed() &&
      !/^[a-z]:|[\\\x00-\x1f]/i.test(path) && path.split('/').every((s) => s && s !== '.' && s !== '..') &&
      typeof text === 'string' && text.isWellFormed() && !modules.has(path),
      'GRAPH', 'Expected unique relative paths and source strings')
    const size = Buffer.byteLength(text)
    limit(size <= 4 * 1024 * 1024 && (bytes += size) <= 16 * 1024 * 1024)
    const lang = language(path)
    const mod = { id: path + '#<module>', path, name: posix.basename(path), qualifiedName: '<module>',
      kind: 'module', language: lang, start: 1, end: 1 + (text.match(/\r\n?|\n|[\u2028\u2029]/g)?.length ?? 0),
      column: 1, parent: null }
    ids.add(mod.id)
    modules.set(path, mod)
    symbols.push(mod)
    if (lang === 'python') pythonFiles.push({ path, text })
    else if (lang) scriptFiles.push({ path, text })
  }

  function link(from, to, kind, name, line, column) {
    limit(edges.length + unresolved.length < 200000)
    const loc = { from: from.id, path: from.path, kind, name, line, column }
    if (to) edges.push({ ...loc, to: to.id })
    else unresolved.push(loc)
  }
  function declare(parent, name, kind, start, end, column) {
    const { path, language } = parent
    const qualifiedName = parent.kind === 'module' ? name : parent.qualifiedName + '.' + name
    limit(symbols.length < 50000 && qualifiedName.length <= 2048)
    const key = path + '#' + qualifiedName
    let id = key
    if (ids.has(id)) id += '@' + start + '_' + column
    if (ids.has(id)) id += '_' + symbols.length
    ids.add(id)
    const node = { id, path, language, name, qualifiedName, kind, start, end, column, parent: parent.id }
    symbols.push(node)
    const group = language === 'python' ? 'py:' : 'js:'
    if (!names.has(group + name)) names.set(group + name, [])
    const candidates = names.get(group + name)
    if (candidates.length < 12) candidates.push(id)
    link(parent, node, 'contains', name, start, column)
    return node
  }
  const graph = { modules, declare, link, diagnostics }
  if (scriptFiles.length) scripts(scriptFiles, graph)
  if (pythonFiles.length) python(pythonFiles, graph)
  for (const item of unresolved) {
    const group = modules.get(item.path).language === 'python' ? 'py:' : 'js:'
    item.candidates = [...(names.get(group + item.name.split('.').at(-1)) ?? [])]
  }
  return { symbols, edges, unresolved, diagnostics }
}

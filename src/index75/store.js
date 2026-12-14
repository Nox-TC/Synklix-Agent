import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { check } from '../core.js'
import { hash } from '../repo72/cache.js'

const maxBytes = 32 * 1024 * 1024
const secure = (stat) => stat.uid === process.getuid() && !(stat.mode & 0o077)
const safe = (ok) => check(ok, 'CACHE', 'Unsafe graph cache')
let format
function fingerprint() {
  if (!format) {
    const h = createHash('sha256')
    for (const file of ['index.js', 'scripts.js', 'python.py'])
      h.update(readFileSync(new URL('../graph73/' + file, import.meta.url)))
    const require = createRequire(import.meta.url)
    format = h.update(require('typescript/package.json').version).update(process.version).digest('hex')
  }
  return format
}

// The cache never stores a decryption key. A reader must first materialize
// the same approved sources. This cannot hide a graph from a source owner.
function derive(files, scope, revision) {
  const h = createHash('sha256').update('Synklix-index75-v1').update(scope).update(revision)
  if (files.some((f) => /\.pyi?$/i.test(f.path))) {
    // A changed interpreter can change the AST even with identical inputs.
    const python = spawnSync('python3', ['-I', '-S', '-B', '-VV'], { timeout: 5000, maxBuffer: 16384 })
    if (python.status !== 0 || !python.stdout?.length) return null
    h.update(python.stdout)
  }
  for (const file of files) h.update(file.text)
  return h.digest()
}

export function openStore(repository, project) {
  const base = resolve(repository.directory),
    dir = join(base, '.index75')
  const scope = hash(
    JSON.stringify([
      fingerprint(),
      project,
      realpathSync(repository.root),
      repository.extensions,
      repository.exclude,
    ]),
  )
  const target = join(dir, scope + '.graph')
  mkdirSync(dir, { mode: 0o700, recursive: true })
  function checkDirectory() {
    const stat = lstatSync(dir)
    safe(lstatSync(base).isDirectory() && stat.isDirectory() && secure(stat))
  }
  checkDirectory()
  function load(files, revision) {
    checkDirectory()
    let fd
    try {
      fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (e) {
      if (e.code === 'ENOENT') return null
      safe(false)
    }
    let bytes
    try {
      const st = fstatSync(fd)
      safe(st.isFile() && st.nlink === 1 && secure(st))
      if (st.size < 28 || st.size > maxBytes + 28) return null
      bytes = Buffer.alloc(st.size)
      let pos = 0
      while (pos < bytes.length) {
        const n = readSync(fd, bytes, pos, bytes.length - pos)
        if (!n) return null
        pos += n
      }
    } finally {
      closeSync(fd)
    }
    const key = derive(files, scope, revision)
    if (!key) return null
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      decipher.setAuthTag(bytes.subarray(12, 28))
      const plain = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
      const graph = JSON.parse(plain.toString('utf8'))
      return ['symbols', 'edges', 'unresolved', 'diagnostics'].every((k) => Array.isArray(graph?.[k]))
        ? graph
        : null
    } catch {
      return null
    } finally {
      key.fill(0)
    }
  }
  function save(graph, files, revision) {
    checkDirectory()
    const plaintext = Buffer.from(JSON.stringify(graph))
    if (plaintext.length > maxBytes) return false
    const iv = randomBytes(12),
      key = derive(files, scope, revision)
    if (!key) return false
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    key.fill(0)
    const data = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const temp = join(dir, randomUUID() + '.tmp')
    try {
      writeFileSync(temp, Buffer.concat([iv, cipher.getAuthTag(), data]), { flag: 'wx', mode: 0o600 })
      renameSync(temp, target)
    } finally {
      try {
        unlinkSync(temp)
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
      }
    }
    return true
  }
  return { load, save }
}

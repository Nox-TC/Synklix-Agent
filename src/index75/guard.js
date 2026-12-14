import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Conservative metadata superset of the repo72 scanner. Node never opens
// candidate source files. A metadata miss sends the request to the normal
// descriptor-based scanner, which alone decides what belongs in the snapshot.
const ignored = new Set([
  'vendor',
  'node_modules',
  'target',
  'dist',
  'build',
  'coverage',
  '__pycache__',
  'venv',
])
const sensitive = /(^|[._-])(secrets?|credentials?|passwords?|tokens?|private[-_]?key|env)([._-]|$)/i
const info = (path) => lstatSync(path, { bigint: true })
const fields = ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs', 'uid', 'gid']
export function unchanged(guard) {
  if (!guard) return false
  try {
    for (const [path, before] of guard) {
      const now = info(path)
      if (fields.some((k) => now[k] !== before[k])) return false
    }
    return true
  } catch {
    return false
  }
}

export function inspect(root, exclude) {
  // Include all potential future inputs. An oversized file, an invalid file
  // or an unreadable file can become eligible without changing its parent.
  const rows = []
  let total = 0
  function walk(dir, prefix, depth) {
    if (depth > 48) return false
    for (const raw of readdirSync(dir, { encoding: 'buffer' })) {
      if (++total > 50000) return false
      const name = raw.toString('utf8')
      if (!Buffer.from(name).equals(raw)) return false
      const path = prefix + name
      if (name.startsWith('.') || ignored.has(name) || sensitive.test(name) || exclude.has(path)) continue
      if (Buffer.byteLength(path) > 1024) return false
      const full = join(dir, name),
        stamp = info(full)
      rows.push([full, stamp])
      if (stamp.isDirectory() && !walk(full, path + '/', depth + 1)) return false
    }
    return true
  }
  try {
    const stamp = info(root)
    if (!stamp.isDirectory()) return null
    rows.push([root, stamp])
    return walk(root, '', 0) ? rows : null
  } catch {
    return null
  }
}

import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
const root = fileURLToPath(new URL('../', import.meta.url))
const read = (path) => readFileSync(join(root, path), 'utf8')
const pkg = JSON.parse(read('package.json'))
assert.equal(pkg.license, 'MIT')
assert.equal(pkg.name, 'synklix-agent')
assert.equal(pkg.publishConfig?.registry, 'https://registry.npmjs.org/')
assert.equal(pkg.publishConfig?.access, 'public')
assert(!pkg.private, 'Package is marked private')
for (const bin of Object.values(pkg.bin)) assert(existsSync(join(root, bin)), bin)
const hashes = JSON.parse(read('models/checksums.json'))
assert.equal(Object.keys(hashes).length, 5)
for (const [name, sum] of Object.entries(hashes)) {
  assert.equal(createHash('sha256').update(read(name)).digest('hex'), sum, name)
}
for (const name of [
  ...readdirSync(root),
  ...readdirSync(join(root, 'docs')).map((f) => 'docs/' + f),
  'benchmarks/README.md',
].filter((f) => f.endsWith('.md'))) {
  for (const m of read(name).matchAll(/\]\(([^)]+)\)/g)) {
    const target = m[1].split('#')[0]
    if (target && !target.startsWith('https://'))
      assert(existsSync(resolve(root, dirname(name), target)), name + ' links to missing ' + target)
  }
}
console.log('Verified runtime entry points, five model files and local documentation links.')

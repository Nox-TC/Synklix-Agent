import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFlightRecorder } from '../src/flight75/index.js'
import { analyzeFlight, inspectFlight, verifiedChange } from '../src/diagnostics76/index.js'

async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), 'diagnostics76-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'project')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'main.js'), 'export const value = 2\n')
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n')
  return { temp, root }
}

const edit = {
  path: 'src/main.js',
  before: 'export const value = 2\n',
  after: 'export const value = 3\n',
}

test('signed journals detect repeated requests and context without inventing billed tokens', async (t) => {
  const { temp } = await fixture(t)
  const directory = join(temp, 'log')
  const recorder = createFlightRecorder({ directory })
  const request = { op: 'focus', query: 'private-marker' }
  const reply = {
    text: 'const answer = 6',
    id: 'selection',
    tokens: 71,
    target: 55,
  }
  for (let i = 0; i < 2; i++)
    recorder.record(
      {
        op: 'focus',
        status: 'completed',
        after: 71,
        target: 55,
        framedTokens: 225,
        ms: 1,
      },
      request,
      reply,
    )
  recorder.record({
    op: 'follow',
    status: 'escalate',
    reason: 'STALE',
    reread: true,
    retry: true,
  })
  recorder.record({
    op: 'review-focus',
    status: 'completed',
    verified: true,
    correct: false,
  })
  recorder.close()
  const report = inspectFlight(directory, recorder.session, {
    largeFrameTokens: 200,
  })
  const findings = Object.fromEntries(report.findings.map((item) => [item.type, item]))
  assert.equal(report.events, 4)
  assert.equal(report.coverage.providerUsage, 0)
  assert.equal(report.coverage.frames, 2)
  assert.equal(report.totals.providerUSD, null)
  assert.equal(findings['duplicate-context'].events, 1)
  assert.equal(findings['repeated-requests'].localTokens, 71)
  assert.deepEqual(findings['repeated-requests'].examples, [2])
  assert.equal(findings['framing-overhead'].localTokens, 308)
  assert.equal(findings['target-overruns'].events, 2)
  assert.equal(findings['target-overruns'].localTokens, 32)
  assert.equal(findings['large-frames'].events, 2)
  for (const name of ['repeat-reads', 'retries', 'operation-failures', 'stale-context', 'verified-misses'])
    assert.equal(findings[name].events, 1)
  assert.doesNotMatch(JSON.stringify(report), /private-marker|private-selection-id|answer = 6/)
  const path = join(directory, recorder.session + '.jsonl')
  await writeFile(path, (await readFile(path, 'utf8')).replace('STALE', 'UNKNOWN'))
  assert.throws(() => inspectFlight(directory, recorder.session), {
    code: 'FLIGHT',
  })
})

test('different base references are distinct requests and provider usage has independent coverage', () => {
  const request = 'a'.repeat(64)
  const rows = [
    { session: 'a', request, baseSeq: 1, input: 20, output: 3, usd: 0.001 },
    {
      session: 'a',
      request,
      baseSeq: 2,
      after: 500,
      before: 6000,
      target: 600,
    },
    {
      session: 'b',
      request,
      baseSeq: 2,
      input: 50,
      output: 1,
      reason: 'hard-budget',
    },
  ]
  const report = analyzeFlight(rows)
  assert.equal(report.coverage.providerUsage, 2)
  assert.equal(report.coverage.providerCost, 1)
  assert.equal(report.totals.providerInputTokens, 70)
  assert.equal(report.totals.providerOutputTokens, 4)
  assert.equal(report.totals.sourceTokens, 500)
  assert.equal(report.totals.providerUSD, 0.001)
  assert.deepEqual(
    report.findings.map((item) => item.type),
    ['budget-failures'],
  )
})

test('behavioral test sees the staged source, while the repository retains the original until publication', async (t) => {
  const { root } = await fixture(t)
  const path = join(root, edit.path)
  await chmod(path, 0o750)
  await mkdir(join(root, '.git'))
  await writeFile(join(root, '.git', 'config'), 'local fixture')
  await writeFile(join(root, '.env.local'), 'private fixture')
  let stagedDirectory
  const result = await verifiedChange({
    root,
    edits: [edit],
    async verify({ directory, paths }) {
      stagedDirectory = directory
      assert.deepEqual(paths, [edit.path])
      assert.equal(await readFile(path, 'utf8'), edit.before)
      assert.doesNotMatch((await readdir(directory)).join(' '), /\.git|\.env\.local/)
      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "import { value } from './src/main.js'; process.exit(value * 8 === 24 ? 0 : 1)",
        ],
        { cwd: directory },
      )
      return { passed: child.status === 0 }
    },
  })
  assert.deepEqual(result, { status: 'applied', paths: [edit.path] })
  assert.equal(await readFile(path, 'utf8'), edit.after)
  assert.equal((await stat(path)).mode & 0o777, 0o750)
  await assert.rejects(stat(stagedDirectory), { code: 'ENOENT' })
})

test('failed, throwing and malformed verifiers preserve original contents', async (t) => {
  const { root } = await fixture(t)
  for (const [verify, reason] of [
    [async () => ({ passed: false }), 'verification-failed'],
    [
      async () => {
        throw Error('private verifier stderr')
      },
      'verifier-error',
    ],
    [async () => ({ passed: 'yes' }), 'invalid-verdict'],
  ]) {
    const result = await verifiedChange({ root, edits: [edit], verify })
    assert.deepEqual(result, {
      status: 'rejected',
      reason,
      paths: [edit.path],
    })
    assert.equal(await readFile(join(root, edit.path), 'utf8'), edit.before)
  }
})

test('external dependency edits and modifications to the tested snapshot prevent publication', async (t) => {
  const { root } = await fixture(t)
  const source = join(root, edit.path)
  const modifiedFixture = await verifiedChange({
    root,
    edits: [edit],
    async verify({ directory }) {
      await writeFile(join(directory, 'package.json'), '{"type":"commonjs"}\n')
      return { passed: true }
    },
  })
  assert.equal(modifiedFixture.reason, 'staged-checkout-changed')
  const externalEdit = await verifiedChange({
    root,
    edits: [edit],
    async verify() {
      await writeFile(join(root, 'package.json'), '{"type":"commonjs"}\n')
      return { passed: true }
    },
  })
  assert.equal(externalEdit.status, 'conflict')
  assert.equal(await readFile(source, 'utf8'), edit.before)
  assert.equal(await readFile(join(root, 'package.json'), 'utf8'), '{"type":"commonjs"}\n')
})

test('competing verified calls cannot both publish a patch for the same original', async (t) => {
  const { root } = await fixture(t)
  let staged = 0
  let release
  const ready = new Promise((resolve) => {
    release = resolve
  })
  async function verify() {
    staged++
    if (staged === 2) release()
    await ready
    return { passed: true }
  }
  const other = { ...edit, after: 'export const value = 4\n' }
  const results = await Promise.all([
    verifiedChange({ root, edits: [edit], verify }),
    verifiedChange({ root, edits: [other], verify }),
  ])
  assert.deepEqual(results.map((result) => result.status).sort(), ['applied', 'conflict'])
  assert.equal(
    await readFile(join(root, edit.path), 'utf8'),
    results[0].status === 'applied' ? edit.after : other.after,
  )
})

test('relative scope, symlink targets and hard links are rejected before verification', async (t) => {
  const { root, temp } = await fixture(t)
  const outside = join(temp, 'outside.js')
  await writeFile(outside, edit.before)
  const verify = async () => assert.fail('Out-of-scope verifier ran')
  await assert.rejects(
    verifiedChange({
      root,
      edits: [{ ...edit, path: '../outside.js' }],
      verify,
    }),
    { code: 'CHANGE' },
  )
  await symlink(outside, join(root, 'alias.js'))
  assert.equal(
    (
      await verifiedChange({
        root,
        edits: [{ ...edit, path: 'alias.js' }],
        verify,
      })
    ).status,
    'conflict',
  )
  const { link } = await import('node:fs/promises')
  await link(outside, join(root, 'hard.js'))
  assert.equal(
    (
      await verifiedChange({
        root,
        edits: [{ ...edit, path: 'hard.js' }],
        verify,
      })
    ).status,
    'conflict',
  )
  assert.equal(await readFile(outside, 'utf8'), edit.before)
})

test('publisher restores earlier targets after an I/O failure during a later replacement', async (t) => {
  const { root } = await fixture(t)
  const extra = join(root, 'src', 'other.js')
  await writeFile(extra, edit.before)
  const helper = fileURLToPath(new URL('../src/diagnostics76/transaction.py', import.meta.url))
  const script = `
import os, runpy, sys
helper = runpy.run_path(sys.argv[1])
root = os.open(sys.argv[2], os.O_RDONLY | os.O_DIRECTORY)
changes = {'src/main.js': (b'export const value = 2\\n', b'new\\n'),
           'src/other.js': (b'export const value = 2\\n', b'next\\n')}
_, _, originals = helper['walk'](root, changes, helper['SKIP'])
replace = os.replace
calls = 0
def fault_on_second(*args, **kwargs):
    global calls
    calls += 1
    if calls == 2:
        raise OSError('injected I/O error')
    return replace(*args, **kwargs)
os.replace = fault_on_second
try:
    helper['publish'](root, sys.argv[2], changes, originals)
except OSError:
    assert calls == 3
else:
    raise AssertionError('The injected failure did not propagate')
finally:
    os.close(root)
`
  const result = spawnSync('python3', ['-I', '-S', '-B', '-c', script, helper, root], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(await readFile(join(root, edit.path), 'utf8'), edit.before)
  assert.equal(await readFile(extra, 'utf8'), edit.before)
  assert.deepEqual((await readdir(join(root, 'src'))).sort(), ['main.js', 'other.js'])
})

test('an unrelated non-UTF-8 filename does not block an edit', async (t) => {
  const { root } = await fixture(t)
  await writeFile(Buffer.concat([Buffer.from(root + '/bad'), Buffer.from([0xff]), Buffer.from('.txt')]), 'x')
  let called = false
  const result = await verifiedChange({
    root,
    edits: [edit],
    async verify() {
      called = true
      return { passed: true }
    },
  })
  assert.equal(result.status, 'applied')
  assert.equal(called, true)
  assert.equal(await readFile(join(root, edit.path), 'utf8'), edit.after)
})

test('a signed recorder journal containing signed zero reads back', async (t) => {
  const { temp } = await fixture(t)
  const directory = join(temp, 'log-negzero')
  const recorder = createFlightRecorder({ directory })
  recorder.record({ op: 'focus', status: 'completed', after: -0 }, { op: 'focus', query: 'q' }, { text: 't' })
  recorder.close()
  const report = inspectFlight(directory, recorder.session)
  assert.equal(report.events, 1)
})

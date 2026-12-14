#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { createFlightRecorder } from './src/flight75/index.js'
import { runGateway } from './src/gateway74/index.js'

const help = `Usage:
  synklix-gateway [--flight=PRIVATE_DIR] [--max-tokens=512] [--read-only=name1,name2] [--timeout-ms=30000] -- command [args...]
  synklix-gateway [--flight=PRIVATE_DIR] [--max-tokens=512] --demo

Start a tools-only MCP stdio gateway. Use a trusted, read-only upstream.
--read-only asserts safety for named tools without a readOnlyHint.
--demo runs an offline MCP fixture and waits for JSON-RPC on stdin.`

function options(argv) {
  const split = argv.indexOf('--')
  const flags = split === -1 ? argv : argv.slice(0, split)
  const values = new Map()
  for (const arg of flags) {
    const m = /^(--flight|--max-tokens|--read-only|--timeout-ms)=(.+)$/.exec(arg)
    const key = m?.[1] ?? arg
    if ((!m && arg !== '--demo') || values.has(key)) throw new Error()
    values.set(key, m?.[2])
  }
  const demo = values.has('--demo')
  if (demo !== (split === -1)) throw new Error()
  return {
    flight: values.get('--flight'),
    command: demo ? process.execPath : argv[split + 1],
    args: demo ? [fileURLToPath(new URL('./src/gateway74/demo.js', import.meta.url))] : argv.slice(split + 2),
    readOnly: values.get('--read-only')?.split(','),
    maxTokens: Number(values.get('--max-tokens') ?? 512),
    timeoutMs: Number(values.get('--timeout-ms') ?? 30000),
  }
}

const args = process.argv.slice(2)
if (args.length === 1 && ['--help', '-h'].includes(args[0])) console.log(help)
else {
  let config, recorder
  const controller = new AbortController()
  const stop = () => controller.abort()
  try {
    config = options(args)
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    if (config.flight) {
      recorder = createFlightRecorder({ directory: config.flight })
      console.error('Synklix session', recorder.session)
    }
    await runGateway({ ...config, recorder, signal: controller.signal })
  } catch (e) {
    console.error(
      !config || ['CONFIG', 'BUDGET'].includes(e?.code)
        ? help
        : 'Gateway stopped. Check the trusted upstream.',
    )
    process.exitCode = 1
  } finally {
    recorder?.close()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

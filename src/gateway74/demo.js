// Inert, local MCP server. No user files or external services.
import { readFrames } from '../mcp/input.js'
import { readFileSync } from 'node:fs'

const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const tools = ['demo_logs', 'demo_git_diff', 'demo_tests', 'demo_search'].map((name) => ({
  name,
  description: 'Read an offline ' + name.slice(5) + ' fixture.',
  annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false },
}))
function fixture(name) {
  if (name === 'demo_git_diff')
    return 'diff --git a/calc.js b/calc.js\n--- a/calc.js\n+++ b/calc.js\n@@ -1 +1 @@\n-return a\n+return b\n'
      + ' context\n'.repeat(500)
  const rows = Array.from({ length: 500 }, (_, i) => {
    if (name === 'demo_search') return 'src/item.js:' + (i + 1) + ': const item' + i + ' = ' + i
    if (name === 'demo_tests') return 'ok ' + (i + 1) + ' - case ' + i
    return 'INFO sample ' + i
  })
  if (name === 'demo_tests') rows[412] = 'FAIL case 412 expected 3 received 5'
  if (name === 'demo_logs') rows[412] = 'ERROR queue timeout in task 412'
  return rows.join('\n') + '\n'
}
for await (const line of readFrames(process.stdin)) {
  if (line === null) break
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  let result
  if (method === 'initialize') result = {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: 'synklix-gateway-demo', version },
  }
  else if (method === 'tools/list') result = { tools }
  else if (method === 'tools/call' && tools.some((tool) => tool.name === params.name))
    result = { content: [{ type: 'text', text: fixture(params.name) }] }
  else result = {}
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
}

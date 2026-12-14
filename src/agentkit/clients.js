import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { check } from '../core.js'

export function agentConfig(
  client,
  {
    directory,
    project,
    repository,
    flight,
    diagnose = false,
    monitor = false,
    persistGraph = false,
    discover = false,
    share = false,
    writable = false,
  } = {},
) {
  const command = process.execPath
  const args = [fileURLToPath(new URL('../../agent.js', import.meta.url)), '--mcp']
  if (directory) args.push('--memory=' + resolve(directory))
  if (project) args.push('--project=' + project)
  if (repository) {
    check(
      typeof repository.root === 'string' && typeof repository.directory === 'string',
      'CLIENT',
      'Set a root and a private index directory',
    )
    args.push('--root=' + resolve(repository.root), '--index=' + resolve(repository.directory))
  }
  if (flight !== undefined) {
    check(typeof flight === 'string' && flight.length > 0, 'CLIENT', 'Choose a private recording directory')
    args.push('--flight=' + resolve(flight))
  }
  if (monitor) args.push('--monitor')
  if (diagnose) args.push('--diagnose')
  if (persistGraph) {
    check(repository, 'CLIENT', 'Graph persistence requires a repository')
    args.push('--graph-cache')
  }
  if (discover) {
    check(writable, 'CLIENT', 'Discovery needs learning mode')
    args.push('--discover')
  }
  if (share) args.push('--share')
  if (writable) args.push('--learn')
  check(
    args.every((s) => !/[\x00-\x1f]/.test(s)),
    'CLIENT',
    'Invalid client option',
  )
  if (client === 'claude') return { mcpServers: { synklix: { type: 'stdio', command, args } } }
  if (client === 'opencode')
    return { mcp: { synklix: { type: 'local', command: [command, ...args], enabled: true } } }
  if (client === 'codex')
    return (
      '[mcp_servers.synklix]\ncommand = ' +
      JSON.stringify(command) +
      '\nargs = ' +
      JSON.stringify(args) +
      '\n'
    )
  check(false, 'CLIENT', 'Expected codex, claude or opencode')
}

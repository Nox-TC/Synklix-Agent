import { check } from '../core.js'
import { createContextCompiler, packDelta, applyDelta } from '../compiler73/index.js'

// Session owner chooses the directory, project and recording policy.
// Requests have no access to the constructor or paths outside that root.
export function contextService({ repository, project, rememberContext = false, encoding }) {
  let compiler
  function open() {
    check(repository, 'POLICY', 'Configure a repository at startup')
    return (compiler ??= createContextCompiler({
      repository,
      project,
      remember: rememberContext,
      encoding,
      hardMaxTokens: 32768,
    }))
  }
  function run(q) {
    switch (q.op) {
      case 'compile-context': {
        const r = open().compile(q)
        // Keep graph metadata outside the model's context. The caller can inspect
        // individual symbols separately without transmitting the whole index.
        const { id, status, mode, reason, strategy, text, transport, tokens, fullTokens, omittedFiles } = r
        return { id, status, mode, reason, strategy, transport, tokens, fullTokens, omittedFiles, text }
      }
      case 'expand-context':
        return open().expand(q.id)
      case 'context-graph':
        return open().inspect(q)
      case 'context-predict':
        return open().predict(q)
      case 'context-used':
        return open().observe(q.id)
      case 'context-delta':
        return packDelta(q.previous, q.text, { encoding, maxTokens: q.maxTokens })
      case 'context-apply':
        return { text: applyDelta(q.previous, q.text) }
      default:
        check(false, 'REQUEST', 'Unsupported context operation')
    }
  }
  return { run, stats: () => compiler?.stats(), close: () => compiler?.close() }
}

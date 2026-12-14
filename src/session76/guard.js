import { createSelector76 } from './select.js'
import { interpretQuery } from '../query75/interpret.js'
import { check } from '../core.js'

// Same marker grammar as the selector's own completion detection.
const mark = /\b(?:MISSING_LINE|MISSING_CODE|FILL_HERE|MASKED_LINE)\b|<\|?(?:mask|hole|cursor)/i

// Full input is preferable to a lossy guess on generation tasks. If it does
// not fit, report the escalation and let the caller deliberately narrow scope.
export function createGuardedSelector(options) {
  const select = createSelector76(options)
  return function guarded(files, graph, request = {}) {
    check(Array.isArray(files), 'REQUEST', 'Invalid guarded selector input')
    const { query, editPath, focusPath } = request
    const intent = interpretQuery(query, graph, { focusPath: editPath ?? focusPath })
    const protect =
      editPath !== undefined ||
      intent.kind === 'completion' ||
      intent.kind === 'change' ||
      /\b(?:repair|debug|patch|fix|correct the bug|infill)\b/i.test(query) ||
      files.some((f) => typeof f?.text === 'string' && mark.test(f.text))
    if (!protect) return select(files, graph, request)
    const view = select(files, graph, { ...request, query: 'Show all files' })
    const kind = editPath ? 'change' : view.kind === 'completion' ? 'completion' : intent.kind
    return { ...view, kind, protected: true }
  }
}

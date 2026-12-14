import { createSelector76 } from './select.js'
import { interpretQuery } from '../query75/interpret.js'

// Full input is preferable to a lossy guess on generation tasks. If it does
// not fit, report the escalation and let the caller deliberately narrow scope.
export function createGuardedSelector(options) {
  const select = createSelector76(options)
  return function guarded(files, graph, request = {}) {
    const { query, editPath, focusPath } = request
    const intent = interpretQuery(query, graph, { focusPath: editPath ?? focusPath })
    const protect =
      editPath !== undefined ||
      intent.kind === 'completion' ||
      intent.kind === 'change' ||
      /\b(?:repair|debug|patch|fix|correct the bug|infill)\b/i.test(query) ||
      files.some((f) =>
        /^[ \t]*(?:(?:#|\/\/|\/\*)[ \t]*)?(?:MISSING_LINE|MISSING_CODE|FILL_HERE|MASKED_LINE|<\|?(?:mask|hole|cursor)\|?>)(?:[ \t]*\*\/)?[ \t]*$/im.test(
          f.text,
        ),
      )
    if (!protect) return select(files, graph, request)
    const view = select(files, graph, { ...request, query: 'Show all files' })
    return { ...view, kind: editPath ? 'change' : intent.kind, protected: true }
  }
}

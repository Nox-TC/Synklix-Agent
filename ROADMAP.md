# Public roadmap

## 7.6.0 · First standalone release

The local CLI, MCP server, shared source index, guarded selection, five compact weight files and session diagnostics are available together. The original and follow-up retrieval measurements are [published separately](benchmarks/README.md).

## Next milestones

| Priority | Work | Evidence needed |
| --- | --- | --- |
| 1 | Repeat the comparison on end-to-end maintenance tasks with volunteer maintainers. | Matched repositories and task descriptions, successful tests, all retries, total cost and elapsed time. |
| 2 | Improve cross-file evidence selection. | Resolve the caller import and target definition on ambiguous and aliased imports. Publish misses as well as improvements. |
| 3 | Reduce duplicate framing on acknowledged follow-ups. | Compare complete serialized responses. Never omit source another client still needs. |
| 4 | Improve guarded repair context. | Validate actual behavior on unseen bugs. A literal upstream match alone is insufficient. |
| 5 | Revisit the default router. | Keep 7.4 until a fresh comparison supports a switch at comparable quality and cost. |

Feedback is especially useful on cases where a short answer forced you to ask for a larger range. Use the [issue templates](https://github.com/Nox-TC/Synklix-Agent/issues/new/choose). There is no need to share a private repository or connect an account.

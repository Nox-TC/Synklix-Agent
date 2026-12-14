# Shared repository workspace

Synklix 7.6 can serve multiple agents from one approved repository snapshot. Create the workspace in the application that owns the repository and hand out separate clients from `workspace.agent()`. Each client tracks its own acknowledged source. An agent in one workspace cannot reuse a delivery ID issued to another agent.

```js
import { createWorkspace, createGuardedSelector } from 'synklix-agent'

const workspace = createWorkspace({
  repository: { root: './project', directory: '/tmp/my-private-synklix-cache' },
})
const implementer = workspace.agent()
const reviewer = workspace.agent()
const select = createGuardedSelector()

try {
  const first = implementer.select(
    { query: 'Where is calculateTotal defined?', maxTokens: 700 },
    select,
    { prefetch: true },
  )

  // Acknowledge after the receiving agent has retained the response.
  await sendToImplementer(first)
  implementer.acknowledge(first.deliveryId)

  const review = reviewer.select(
    { query: 'Show the declaration of calculateTotal.', maxTokens: 700 },
    select,
  )
  await sendToReviewer(review)
} finally {
  workspace.close()
}
```

The host provides the selector and `sendToImplementer` and `sendToReviewer` callbacks. The guarded selector runs a small local estimator. It makes no provider requests. Closing a client drops its private delivery ledger. Closing the workspace closes all clients and releases the shared snapshot.

## Exact source reads and lazy graph construction

Use `client.read({path,start,end,maxTokens})` for a known repository-relative path and inclusive line range. The first read scans the approved files and defers the graph build. The default `snapshot()` returns the same fields as the 7.5 fast index and materializes the graph. Use `snapshot({graph:false})` to access the file snapshot only. The first selection builds the graph if no caller has built it yet. The optional encrypted graph cache uses the [existing private storage policy](index75.md).

On 33 real modules from the committed Synklix 7.5 source tree, the median time for a cold, fixed line read was 52.769 ms versus 451.320 ms using the eager 7.5 index. Both returned the same 145 source tokens. When the client also needed the full graph, the median total was 467.478 ms versus 451.320 ms. The two paths produced identical graphs. Lazy construction benefits clients that can answer from literal source ranges. A graph-dependent request still pays for parsing.

## Shared cache and prefetch

The cache retains up to 64 verified source views per current revision. A hit requires the same selector function and request settings. Exact requests can reuse a previous view. Different phrasings can reuse a declaration view only if the question follows a supported declaration pattern, the identifier resolves uniquely, and the original view contains the full declaration. A source change drops all cached views and prefetched line tables.

The cached response gets a new delivery ID and omits the original selector's review ID. Cache use is suitable for deterministic selectors. Pass `{cache:false}` for selectors whose behavior changes with reviews or other host state. The cache keeps source views in memory only. Any agent that shares a workspace has access to that workspace's whole approved source scope. Use separate workspaces for different repository permissions.

The opt-in `prefetch` flag ranks up to three related paths from resolved calls, imports and references. Prefetch prepares line offsets for files already in memory and returns the predicted paths as metadata. Their source stays out of the selected view. A later source request can use the offsets. `prefetchPlanned` counts newly prepared tables and `prefetchUsed` counts those reused by a source request.

The controlled sharing run used one selector call across three equivalent requests when cache sharing was enabled, compared with three calls without it. Both clients received 1,246 source tokens on first delivery. The acknowledging client received zero source tokens for its repeated view.

## Source delivery

Select returns a `deliveryId`. Store the view in the receiving agent's context and call `client.acknowledge(deliveryId)` only after it accepts the delivery. Include that ID as the `base` on a later request. A `text` response is independent. A `replace` response supersedes a stale base. An `append` response contains only source ranges still missing from that base. A caller that dropped its prior context starts with a new request and omits `base`.

Use `client.follow({base,path,start,end,maxTokens})` for a known range, or `client.follow({base,all:true,maxTokens})` to request remaining files. A continuation with a stale revision raises `STALE`. When a range spans more source than the budget allows, `complete:false` indicates additional source remains. The returned spans identify what was sent. The workspace keeps at most 24 delivery IDs per client.

The workspace checks reported ranges against source text before using them to skip lines. A range that would exceed the budget remains undelivered. Token limits count source text and its range headers. Tool JSON and provider framing are extra.

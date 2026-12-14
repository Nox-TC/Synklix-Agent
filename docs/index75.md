# Fast graph snapshots

`createFastIndex` builds an isolated file and code graph snapshot. It uses the repository scanner for source access. It can reuse a validated session graph or, with explicit opt-in, an encrypted graph from an earlier process. Use [the 7.4 index](index74.md) for standalone lexical search and predictive preparation.

```js
import { createFastIndex } from './src/index75/index.js'

const index = createFastIndex({
  repository: { root: './src', directory: '/tmp/my-private-synklix-cache' },
  project: 'shop',
  persistGraph: true,
})
try {
  const snapshot = index.snapshot()
  console.log(snapshot.revision, snapshot.graph.symbols.length)
  console.log(index.snapshot().stats)
} finally {
  index.close()
}
```

All calls are synchronous. Each snapshot returns independent `files`, `graph`, `revision` and `stats` values. A file contains its relative path, text and SHA-256 digest. The revision covers the ordered paths and digests. The caller owns the root's parent path and the cache location. Use a private cache directory outside the source tree. The repository scanner requires POSIX descriptors and Python 3.

## What changes on a warm read

Before the scanner materializes the first snapshot, Node collects local metadata on the root, directories and potential inputs, including files that could become eligible later. After materialization it checks the collected metadata again. A detected change during this work rejects the snapshot with `STALE`. When a complete metadata check is unavailable the implementation uses the repository scanner and disables fast reuse for that snapshot.

A subsequent call checks device, inode, mode, link count, ownership, size, mtime and ctime for the in-memory entries. Unchanged directory metadata covers additions and removals, including additions inside previously empty directories. Unchanged file metadata covers edits to existing paths. A complete match avoids a Python startup and all source reads. A changed or missing entry returns control to the descriptor-based repository scanner. On traversal failure the call throws and discards the prior fast path. Files are read only through the repository scanner.

These checks assume reliable filesystem metadata. They cannot provide an atomic transaction against concurrent writers. Use `snapshot({force:true})` to reread approved source and reparse the graph regardless of cached metadata. An edit that changes the revision rebuilds the entire graph, preserving cross-file bindings. Source reads stay incremental within a session.

## Persistence and boundaries

The default stores only the scanner's private hashed metadata and lexical filters. `persistGraph: true` additionally maintains one encrypted graph per project, root, repository policy and parser configuration in `.index75`. The process checks directory ownership, file type and permissions, rejects unsafe cache links and uses an atomic replacement. Graphs with diagnostics or serialized size above 32 MiB stay out of this cache.

A new process must read the approved source files again. The cache uses AES-256-GCM and a fresh random nonce for each write. Key derivation includes the exact current source text, revision, project scope, graph implementation fingerprint and Node and TypeScript versions. Python graphs also include the interpreter version. A missing, truncated, stale or corrupt payload is a cache miss. An unsafe cache location is an error.

The graph contains identifiers and relationships. The module writes no raw source, prompt, query or decryption key to disk. A party with the same sources and scope can derive the key, so this cache cannot protect against someone who knows or can guess those inputs. Keep it private. Turning off graph persistence does not delete earlier entries.

## Counters

`scanRoute` is `metadata` or `repository`. `graphRoute` is `memory`, `disk` or `built`. `sourceReads`, `sourceBytes`, `reused`, `elapsedMs` and `graphMs` describe the latest successful call. `graphMs` includes post-scan checks and graph cache handling. `refreshes`, `fastHits`, `scans`, `graphBuilds`, `graphCacheHits` and `graphWrites` are session totals.

## Verification

Run `node --test test/index75.test.js`.

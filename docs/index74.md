# Incremental lexical index

`createIndex` combines the repository snapshot, a persistent per-file lexical filter, the code graph and local visit history. The caller chooses a trusted repository, cache directory and execution backend. The module performs no network calls.

```js
import { createIndex } from './src/index74/index.js'

const index = createIndex({
  repository: { root: './src', directory: '/tmp/my-private-synklix-cache' },
  project: 'example',
  backend: 'auto',
  workers: 4,
  remember: true,
})
try {
  const { files, graph, revision, stats } = index.snapshot()
  console.log(revision, files.length, graph.edges.length, stats.indexed)
  const hits = await index.searchParallel('createContextMemory', { limit: 10 })
  const paths = [...new Set(hits.map(hit => hit.path))]
  if (paths.length) {
    index.observe(paths)
    console.log(index.prefetch({ paths, limit: 3 }))
  }
} finally {
  index.close()
}
```

## Freshness and persistence

Every public data operation goes through `createRepoMemory.snapshot()`. Its descriptor-based POSIX scanner controls file admission and detects additions, replacements, deletions and stamp changes. Use an owned cache directory outside the repository. The scanner requires Python 3 and POSIX support. The visit store uses Node's built-in SQLite. Use `snapshot({force:true})` to reread and rebuild everything. The scanner has no repository-wide write lock.

The additional index stores SHA-256 path identifiers, source digests and hashed UTF-8 trigram masks. The private checksummed cache uses a separate namespace for the real root, project, repository filters, Unicode version and index format. The index never stores source excerpts or graph names. A fingerprint can reveal membership information. Protect the cache as private data.

Each trigram bucket stores a mask of possible line numbers modulo 32. Search intersects masks before checking actual lines. The final result requires a literal match in the current source, even on a mask collision. Changed files get new masks. Removing a file drops its mask and any prefetched text. A changed index is written as an atomic replacement. A corrupted checksum triggers a rebuild.

`snapshot()` returns isolated file records, graph, revision and statistics. The lexical filters persist between sessions. A fresh process still reads approved source files to materialize their text. The graph lives in memory and rebuilds on revision changes. Lexical search alone does not require the graph.

## Retrieval and preparation

- `search(query, {limit})` and `await searchParallel(query, {limit})` return ordered `{path, line, text}` matches. Line numbers start at one. Search ignores case, trims the query and returns one match per line. Queries accept 1–256 characters. The result limit defaults to 20 and ranges from 1 to 256.
- JavaScript parallel retrieval dispatches candidate files to up to 16 Node workers and rechecks the revision before returning. A changed revision raises `STALE`. Rust distributes work across scoped threads in a local subprocess. Its synchronous host dispatch blocks the calling Node thread while native threads work. Both merge by original file order.
- Call `observe(paths)` after a successful job. `predict({paths,limit})` combines current graph neighbors and recent visits. Cross-session visit learning requires `remember: true`. The in-memory history is always available. Predicted files must still exist in the current graph.
- `prefetch({paths,limit})` eagerly prepares normalized text and line arrays for the predicted files. This is CPU preparation of an approved snapshot. It needs no additional source access for unchanged warm files. The cache holds at most 32 files and 4 MiB of input text. The next prefetch replaces the selection. Revision checks invalidate changed entries. Prediction never changes match ordering or hides other files.
- `stats()` includes the most recent refresh's `indexed`, `reused` and `sourceReads`. It also reports cumulative `graphBuilds`, `totalIndexed`, `prefetchHits` and `fallbacks`. A prefetch hit means a search candidate used prepared data. It does not imply a latency reduction.

## Rust worker and verification

```sh
cargo build --offline --locked --release --manifest-path rust74/Cargo.toml
cargo test --offline --locked --release --manifest-path rust74/Cargo.toml
node --test test/index74.test.js
npm run test:index
```

The standard-library worker was built and tested locally with Rust 1.100.1. It receives bounded text and integers through stdin and emits binary masks or line positions. It receives no repository paths. Keep the executable at `rust74/target/release/synklix-index74` in a trusted installation. The default `auto` backend uses JavaScript when the optional binary is absent or fails. Choose `rust` to require native execution or `js` to disable it. Native parity tests skip if the binary is absent.

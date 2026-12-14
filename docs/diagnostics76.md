# Session diagnostics and verified changes

## Inspect a session

`inspectFlight(directory, session, options)` checks the journal signature chain before analyzing it. `analyzeFlight(rows, options)` also accepts in-memory recorder rows or an exported set of observations. Use the latter with data whose origin and completeness you can verify.

```js
import { inspectFlight } from '../src/diagnostics76/index.js'

const report = inspectFlight(privateJournal, sessionId, { largeFrameTokens: 1200 })
for (const finding of report.findings) console.log(finding.type, finding.events, finding.suggestion)
```

The report shows the number of events with each counter, totals from those observations, and up to eight row positions per finding. It omits request digests, response digests and raw text. Positions start at one in the supplied row order.

| Finding | Evidence |
| --- | --- |
| Repeated requests | Equal recorded request digests in one session with equal base and parent references |
| Duplicate context | Equal completed response digests in one session with a positive view token count |
| Large frames | Framed token count at or above the configured threshold |
| Framing overhead | At least 100 extra framed tokens, with framing at least as large as the view |
| Target overruns | A view exceeded the recorded selection target |
| Budget failures | A recorded budget or line-limit failure |
| Repeat reads and retries | Explicit journal flags or multiple attempts |
| Stale context, failed operations and verified misses | Recorded stale context, failures, rejections, escalations or independently reported checks |

Finding categories can overlap. Their token counts describe local responses and should be interpreted individually. Only reported provider usage contributes to provider totals. A missing provider counter appears as `null`. A delta or continuation can be useful work. Request and response comparisons need the corresponding digests, so sanitized exports generally lack duplicate evidence. A target overrun can be allowed by an adaptive selection policy.

## Verify and apply an edit

`verifiedChange` is a host API for replacing the full contents of existing regular UTF-8 files. Each edit supplies a repository-relative path, expected current text, and proposed replacement text. The verifier receives the staged directory and relative paths. It may run a trusted behavioral check through an isolated runner configured by the host. Return `{ passed: true }` only after the check has actually passed.

```js
import { verifiedChange } from '../src/diagnostics76/index.js'

const result = await verifiedChange({
  root,
  edits: [{ path: 'src/price.js', before: original, after: proposal }],
  exclude: ['dist'],
  verify: async ({ directory }) => runPriceRegression(directory),
})
```

Synklix creates a private staged checkout and applies proposed contents there before calling the verifier. On a rejection, a malformed verdict or a thrown verifier error, it discards the staging directory without applying edits. After successful verification it checks the staged files again, acquires an advisory checkout lock, and checks for concurrent source changes. Each published file replaces one original via an atomic rename. If a later rename fails, Synklix restores earlier files where the published version is still present. A conflict during restoration produces a `rollback-failed` status. This multi-file operation requires normal process and filesystem operation through publication. It cannot provide crash-atomicity across several files.

The checkout copy includes regular files on the root filesystem and omits symbolic links, version-control metadata, environment files, common dependency directories and any additional names in `exclude`. Keep paths you need to verify inside the copied scope. Configured exclusions match file or directory basenames throughout the tree. Hard links, setuid/setgid files and files owned by another user cannot be edit targets. Copied and replaced files preserve ordinary permission bits. New files, deletions and special metadata require another workflow.

Run this API with Python 3 and a POSIX local filesystem outside the checkout for temporary staging. The copy is limited to 20,000 entries, 32 directory levels, 16 MiB per copied file and 256 MiB total. Each replacement accepts at most 1 MiB per version and a transaction accepts 32 replacements totaling at most 8 MiB across both versions. Use a narrower checkout or explicit exclusions for large projects. Tests should use ordinary project files and place generated artifacts in an excluded directory. The private checkout makes staged verification reproducible. It does not sandbox candidate code. Use an isolated verifier for untrusted candidates and keep source files under the host's control during publication.

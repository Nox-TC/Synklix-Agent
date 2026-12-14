# Local usage and Codex integration

Run commands in the cloned project after `npm ci --ignore-scripts`. Use a small authorized source root. The following example indexes the agent's own session module and creates a private cache in a temporary directory.

```sh
cache=$(mktemp -d)
node agent.js --root="$PWD/src/session76" --index="$cache" --ask="Where is createCodingTeam defined?" --adaptive
```

The default optimizer is 7.4. The guarded selector uses full source for recognized changes and masked statements. If it cannot fit, narrow the repository scope. The selector accepts up to 1,024 files and 2 MiB of text. A known path can be read directly without materializing the full graph.

## MCP

```sh
node agent.js --root="$PWD/src/session76" --index="$cache" --config=codex
```

This prints a configuration snippet. It does not modify any client settings. Check the absolute paths before using the snippet in a client. Use `--mcp` in place of `--config=codex` to run a stdio server directly. The server exposes the synklix tool. Supply the operation and a request object.

```json
{"op":"select-source","request":{"query":"Where is createCodingTeam defined?","maxTokens":650}}
```

## Interactive JSON lines

Run the following command and enter one JSON object per line. This interface takes the request properties directly.

```sh
node agent.js --root="$PWD/src/session76" --index="$cache" --diagnose
```

1. Ask for `{"op":"select-source","query":"Where is createCodingTeam defined?","maxTokens":650}`.
2. After retaining the response, replace ID in `{"op":"ack-source","id":"ID"}` with the returned identifier.
3. Send `{"op":"read-source","base":"ID","path":"index.js","start":1,"end":25,"maxTokens":400}`.
4. Read the transport field. Append only unseen ranges on append. Replace stale evidence on replace. A plain text response stands alone. Check complete and status before assuming all lines fit.
5. Use `{"op":"source-stats"}` for cache and graph counters. End input to print diagnostics to stderr.

Acknowledge only what the receiving client retains. The next continuation should use the most recent acknowledged ID. No delivery IDs survive a process restart.

## Optional features

Use `--flight=PRIVATE_DIRECTORY` for a signed local recording and `--monitor` for a temporary [loopback monitor](monitor75.md). View a recorded run using `node flight.js PRIVATE_DIRECTORY SESSION_ID new-report.html`. Journals contain metadata and keyed digests. Review any export before sharing it.

The [workspace guide](workspace76.md) explains semantic cache eligibility and predicted neighbors. The [diagnostics guide](diagnostics76.md) covers verification, rollback and limitations. The [index guide](index75.md) describes the optional graph cache. Read the [security policy](../SECURITY.md) before connecting to private code.

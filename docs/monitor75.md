# Local activity monitor

Watch an agent's recorded events in a browser while the agent runs. The
[monitor](../src/monitor75/index.js) is opt-in. It serves a page on IPv4
loopback and embeds all graphics, scripts and styles locally. It needs no
remote dashboard service or runtime browser package.

## Attach to a recorder

```js
import { createFlightRecorder } from './src/flight75/index.js'
import { startMonitor, renderMonitor } from './src/monitor75/index.js'
import { writeFile } from 'node:fs/promises'

const recorder = createFlightRecorder({ origin: 'local' })
const monitor = await startMonitor({ read: recorder.rows, port: 0 })
// Open monitor.url locally. Keep recording in the same process.
// When the session is finished, optionally save a self-contained snapshot.
await writeFile('activity.html', renderMonitor(recorder.rows()), { flag: 'wx', mode: 0o600 })
await monitor.close()
recorder.close()
```

The host supplies a synchronous or asynchronous `read()` returning an array of
version 1 events, oldest first. Use a single trusted source per monitor. The
server reads only while a browser subscribes. It shares a 750 ms polling cycle
across subscribers, with at most one read outstanding. Server-sent events
deliver the initial snapshot and subsequent additions. Rotation, truncation or
correction replaces the view. A read failure or five-second stall marks the
display unavailable. On recovery the next valid snapshot replaces stale data.
The live indicator describes the telemetry connection. A successfully read
recording can include old events or synthetic observations.

**Save HTML** downloads the latest complete projected snapshot, including all
origins and sessions, regardless of the current filters. The saved page runs
offline with the same controls and starts with all events visible. The
standalone `renderMonitor(rows)` function needs no listening socket.

## Reading the view

- Origin and session filters affect every metric. Separate synthetic, benchmark,
  dogfood and local events before comparing workloads. Search and status
  controls affect the event log only. Expand an event to inspect its fields.
- View reduction is the sum of before counts minus the sum of after counts,
  divided by the sum of before counts. Only events with both fields contribute.
  A zero denominator gives a dash. Negative values mean the context grew.
  A full repository may be counted repeatedly. This percentage cannot estimate a provider bill.
  The chart displays the newest pairs that fit. Totals cover all selected pairs.
- P95 uses nearest-rank latency among finite measured durations. Missing
  durations and events marked `timed: false` are excluded.
- Reported USD, input, output, cached input and source reads each show the
  number of contributing events. Unknown counters stay unknown. A measured
  zero is included. Reported USD may cover only part of a session.
- Correct, verified and reread counts use the number of explicit observations
  for each flag as the denominator. A completed operation can have no verdict.

## Access and limits

Keep the randomly generated URL private. Any local process with that URL can
read the projected events. The server checks Host, Origin when present and
browser fetch metadata. It accepts GET requests only. Closing the monitor
disconnects active readers. Up to eight event streams, 50,000 rows and 32 MiB
of projected event JSON are supported.

The projection excludes requests, responses, digests and unrecognized fields.
It retains identifiers, timestamps, labels, reasons, status and selected
numeric and boolean telemetry. Supply safe labels and inspect exports before
sharing. The monitor validates field types. The host is responsible for
verifying recorder integrity and access to the original recording.

## Verification

Run `node --test test/monitor75.test.js` for HTTP, projection and stream checks.

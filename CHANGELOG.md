# Changelog

## 7.6.0 · First standalone release

- Read repository ranges and share the index across authorized clients.
- Acknowledge retained evidence to omit duplicate lines from later reads.
- Run the guarded selector with `--adaptive`. The default remains the 7.4 optimizer.
- Inspect local session diagnostics, repeat reads and framed response sizes.
- Verify edits in a staged copy with host-supplied checks.
- Recount two historical retrieval studies offline with `npm run bench`.

Use the [quickstart](README.md) to try the agent. Repository operations require a POSIX host and Python 3. Large roots may exceed selection limits. No npm registry release is planned for this build.

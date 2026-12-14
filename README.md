# Synklix Agent

**Give coding agents the source lines they need, and keep track of what each one has already read.**

Synklix Agent is an MIT-licensed local context engine for coding assistants. Run it as a Node.js library, a JSON-lines process or an MCP server. It builds a repository index, selects source ranges for a question and can share the index across agents. Each agent has its own record of acknowledged lines.

[Quickstart](#try-it-in-a-minute) · [MCP and Codex](docs/usage.md) · [Measurements](benchmarks/README.md) · [Roadmap](ROADMAP.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## Try it in a minute

Use macOS or Linux with Node.js 22.16+ (Node 24 recommended), npm and Python 3.10+. Rust is optional. No provider account, network service or GPU is needed after dependency installation.

```sh
git clone https://github.com/Nox-TC/Synklix-Agent.git
cd Synklix-Agent
npm ci --ignore-scripts
npm run demo
```

The demo creates a temporary JavaScript file. One agent reads a function and acknowledges it. Repeating the range sends zero additional source tokens. A second agent gets the full text, even when it hits the shared cache. JSON framing still costs tokens.

Ask a question about this checkout from its root.

```sh
node agent.js --root="$PWD/src/session76" --index="$(mktemp -d)" --adaptive \
  --ask="Where is createCodingTeam defined?"
```

The JSON reply includes a source excerpt, path, line numbers and a local token count. Inspect the result before relying on it. Run `node agent.js --help` for CLI options.

## What changes in a real workflow?

Suppose a reviewer and an implementation agent both need the same declaration. Synklix can compute the selection once. The reviewer still receives the declaration even if the implementation agent already has it. A later request can include just the missing neighboring lines. After an edit, the old evidence is checked against the new snapshot.

- **Known location** · Read an exact range without waiting for a full code graph.
- **Code search** · Follow symbols and imports in JavaScript, TypeScript and Python.
- **Session diagnostics** · Inspect repeated requests, large responses and failed selections. Disk logging and the loopback monitor are opt-in.
- **Checked changes** · A trusted application can verify proposed edits in a staged copy before applying them. The MCP client cannot invoke that host API.

## What we measured

The first adaptive selector lost 30 exact answers on 500 questions. We changed it to retain full source for recognized edits and missing code. We then evaluated the guarded version on 200 fresh questions from 22 other public repositories.

| Method | Exact answers | Input + output tokens | Full rereads |
| --- | ---: | ---: | ---: |
| Full source | 163/200 | 493,805 | 0 |
| Synklix 7.4 | 154/200 | 220,853 | 1 |
| Synklix 7.5 | 148/200 | 166,244 | 5 |
| Synklix 7.6 guarded | 166/200 | 239,924 | 2 |

In that follow-up the guarded selector used **51.4% fewer tokens than full source**. Its three-answer lead was inconclusive. It used 8.6% more tokens than 7.4 for twelve additional matches. The 7.4 optimizer remains the default. Use `--adaptive` to opt in.

These internal measurements use DeepSeek Flash and templated questions. They do not establish savings for Codex, complete development projects or autonomous bug repair. Run `npm run bench` to recount the [published measurements](benchmarks/README.md) offline.

## Help us test a real use case

Try a lookup in a repository you are allowed to inspect. Did the answer include the right declaration? Was the next read useful? [Share a small, sanitized example](https://github.com/Nox-TC/Synklix-Agent/issues/new/choose). Keep private code, journal files and provider credentials out of issues.

The first standalone release is 7.6.0. It follows the version numbering of the original Synklix development project. This repository contains the agent runtime and its five compact model files. The npm registry is not used for distribution.

## License

[MIT](LICENSE) © 2026 Nox-TC. See [third-party notices and model provenance](THIRD_PARTY.md).

# Synklix Agent

**Spend fewer tokens on code your agent has already read.**

Synklix Agent finds relevant lines in a local JavaScript, TypeScript or Python repository. When an agent asks for more context, Synklix can send just the missing lines. Use it as an MCP server for coding assistants or as a Node.js library.

[Try the live demo](https://huggingface.co/spaces/JacksJucks/Synklix-Context-Lab) · [Connect to Codex](docs/usage.md) · [Download 7.6.0](https://github.com/Nox-TC/Synklix-Agent/releases/tag/v7.6.0) · [View the data](https://huggingface.co/datasets/JacksJucks/Synklix-Context-Bench)

## When is it useful?

Imagine your agent has already read lines 40–80 of a file and now needs lines 60–100. Once it acknowledges the first read, Synklix returns **only lines 81–100**. A second agent still gets every line it needs. Both agents can reuse the same local index.

| Your task | What Synklix does |
| --- | --- |
| Find a function or trace an import | Returns source excerpts with file paths and line numbers. |
| Read more of a file | Omits previously acknowledged lines while the source stays current. |
| Run a reviewer alongside an implementation agent | Shares retrieval work and tracks each agent’s reads separately. |
| Investigate token waste | Flags duplicate responses, large messages and repeated reads in an opt-in local journal. |

## Try it in a minute

Use macOS or Linux, Node.js 22.16+ (24 recommended), npm and Python 3.10+. No API key or GPU is needed.

```sh
git clone https://github.com/Nox-TC/Synklix-Agent.git
cd Synklix-Agent
npm ci --ignore-scripts
npm run demo
```

The [demo](examples/demo.js) creates a temporary file and asks two agents to read it. Look for this output.

```text
{ initial: 21, delta: 0, secondClient: 21, cached: true }
```

The first agent receives 21 source tokens and zero additional source tokens on a repeat read. The second agent receives all 21 from the shared cache. Message framing still costs tokens.

### Ask a question about this repository

```sh
node agent.js --root="$PWD/src/session76" --index="$(mktemp -d)" \
  --adaptive --ask="Where is createCodingTeam defined?"
```

The JSON response points to [the declaration in index.js](src/session76/index.js#L10). Compare `tokens` with `fullTokens` to see the size of the selected excerpt and the full source. These are local estimates.

### Connect a coding assistant

```sh
node agent.js --root="$PWD/src/session76" --index="$(mktemp -d)" --config=codex
```

This prints a configuration snippet without changing your settings. Choose a source directory you trust before connecting a client. For a live stdio server replace `--config=codex` with `--mcp`. See the [usage guide](docs/usage.md) for request examples and the acknowledgment protocol.

## How much does it save?

In an internal test on **200 questions from 22 public repositories**, the guarded selector used **51.4% fewer tokens** than sending full source. The counts include input, output and follow-up reads.

| Context sent to DeepSeek Flash | Exact answers | Total tokens | Full rereads |
| --- | ---: | ---: | ---: |
| Full source | 163/200 | 493,805 | 0 |
| Synklix 7.4 (default) | 154/200 | 220,853 | 1 |
| Synklix 7.5 | 148/200 | 166,244 | 5 |
| Synklix 7.6 (`--adaptive`) | 166/200 | 239,924 | 2 |

The three-answer lead over full source was inconclusive. Compared with 7.4, the guarded selector used 8.6% more tokens for 12 additional matches.

**Why keep full source for some tasks?** Our first adaptive policy lost 30 exact answers on a separate 500-question study. Most of the loss came from completing missing code. The revised policy keeps full input for recognized edits and missing statements, or reports that it cannot fit the budget.

These tests measure code retrieval. They do not predict savings on full development projects or Codex bills. Run `npm run bench` to recount [all 700 tasks](benchmarks/README.md) offline.

## Agent, model or dataset?

- **[Synklix Agent](docs/usage.md)** selects and delivers code. It includes the local model weights.
- **[Synklix Context V4](https://huggingface.co/JacksJucks/Synklix-Context-V4)** estimates whether a proposed snippet might lead to another read or a wrong answer. Use it to build your own selector.
- **[Synklix Context Bench](https://huggingface.co/datasets/JacksJucks/Synklix-Context-Bench)** contains 2,800 anonymized trial records. Compare methods without sharing source code.
- **[Synklix Context Lab](https://huggingface.co/spaces/JacksJucks/Synklix-Context-Lab)** lets you filter the results and try the model in your browser.

## Privacy and limits

Indexing runs locally. Your assistant decides which excerpts it sends to an external model. Clients sharing an index must be authorized for the same source root. A focus path is a relevance hint. The selector accepts up to 1,024 files and 2 MiB of text. Narrow the root for larger repositories.

[Shared workspace](docs/workspace76.md) · [Session diagnostics](docs/diagnostics76.md) · [Security policy](SECURITY.md)

## Help improve retrieval

Did the agent miss an important line or ask for too much code? [Tell us what happened](https://github.com/Nox-TC/Synklix-Agent/issues/1). A short, sanitized example is enough. Keep private code and raw journals out of reports.

[Contributing](CONTRIBUTING.md) · [Roadmap](ROADMAP.md) · [MIT license](LICENSE) © 2026 Nox-TC · [Third-party notices](THIRD_PARTY.md)

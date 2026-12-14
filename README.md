# Synklix Agent

**Cut token costs and get your coding agent to the right lines faster.**

Synklix finds the code your agent needs, caches the result locally and skips lines the agent already has. Use it with Codex or another MCP client, or build it into a Node.js agent.

[**See your potential savings →**](https://huggingface.co/spaces/JacksJucks/Synklix-Context-Lab) · [**Install from npm**](https://www.npmjs.com/package/synklix-agent) · [Connect to Codex](docs/usage.md) · [Download 7.6.0](https://github.com/Nox-TC/Synklix-Agent/releases/tag/v7.6.0)

| What improved | What we measured |
| --- | --- |
| **51.6% lower token cost per correct answer** | $0.461 → $0.223 per 1,000 correct answers at fixed prices. |
| **51.4% fewer tokens** | 493,805 → 239,924 input and output tokens, including retries. |
| **451 ms → 53 ms to read a known range** | Median time to the first local read in a separate 33-module test, with graph parsing deferred. |

The cost figures compare guarded 7.6 with full source on [200 retrieval questions](benchmarks/README.md) using DeepSeek Flash. The [speed test](docs/workspace76.md#exact-source-reads-and-lazy-graph-construction) compares local reads with the eager 7.5 index. Work that needed the full graph took 467 ms with deferred parsing. Your savings depend on the workload and model.

## Why pay twice for the same lines?

An agent reads lines 40–80, then asks for 60–100. After it acknowledges the first read, Synklix sends **only lines 81–100**. That is 20 new lines instead of resending 41.

- **Spend less on repeated context.** Return the relevant function or import chain and expand it on demand.
- **Start reading sooner.** Fetch a known range before building the full code graph.
- **Reuse work across agents.** A reviewer can reuse the same local index and cached selection. Each agent tracks its own reads.
- **Find wasted tokens.** Optional local diagnostics flag duplicate responses, large messages and repeated reads.

Supports JavaScript, TypeScript and Python. Source selection runs locally without a GPU or a paid model call.

## Install from npm

Use macOS or Linux, Node.js 22.16+ (24 recommended), npm and Python 3.10+. No API key or GPU is needed.

```sh
npm install synklix-agent
npx synklix-agent --version
```

Ask a question inside a trusted project. Replace the example symbol with a function from your code.

```sh
npx synklix-agent --here --adaptive --ask="Where is calculateTotal defined?"
```

For a local MCP server run `npx synklix-agent --here --mcp`. Read the [MCP guide](docs/usage.md) before granting a client access to your code.

## Try it in a minute

Want a working example without sharing your own code? Run the two-agent demo from source.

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

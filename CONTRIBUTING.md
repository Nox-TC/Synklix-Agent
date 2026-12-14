# Contributing to Synklix Agent

Small reproductions are useful even when you cannot propose a fix. Start with the [open issues](https://github.com/Nox-TC/Synklix-Agent/issues) and the [roadmap](ROADMAP.md). For sensitive reports use the [security policy](SECURITY.md).

## Local checks

Use Node.js 22.16+ with npm and Python 3.10+ on a POSIX system. Use a current stable Rust toolchain for the optional native index.

```sh
npm ci --ignore-scripts
npm run check
npm run demo
npm run bench
npm test
```

For Rust parity checks run `npm run build:index` and `npm run test:index` before `npm test`. The JavaScript backend is available when the optional binary is absent. The suite uses temporary directories. Do not point tests at a personal checkout. No provider key is needed.

## Pull requests

1. Fork the repository, create a branch and reproduce one problem using a small original fixture.
2. Keep changes focused. Add a regression test under test/ and run it with `node --test test/session76.test.js` or the appropriate file.
3. Include the checks you ran, failures or skips and any change to the CLI or MCP response.
4. For optimization work, compare identical inputs. Report correct answers, retries, total tokens and time. Separate measured provider usage from local estimates.
5. Keep real customer code, local paths, private journals, API keys and downloaded repositories out of commits. Never add a paid call or send a user's source to an external service by default.

Submit only contributions you have the right to license under the [MIT license](LICENSE). Explain the origin and license of any new third-party material. Maintainers review changes before merge. Only maintainers publish releases to npm.

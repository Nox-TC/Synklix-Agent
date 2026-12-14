# Dependencies and model provenance

Synklix Agent's original code and five included weight files are distributed under [MIT](LICENSE). The license does not relicense other projects, external data, or trademarks.

## Runtime dependencies

npm installs these dependencies separately. The [lockfile](https://github.com/Nox-TC/Synklix-Agent/blob/main/package-lock.json) pins versions and package integrity.

| Package | Version | Upstream license |
| --- | --- | --- |
| [js-tiktoken](https://www.npmjs.com/package/js-tiktoken) | 1.0.21 | MIT |
| [base64-js](https://www.npmjs.com/package/base64-js) | 1.5.1 | MIT |
| [TypeScript](https://www.npmjs.com/package/typescript) | 5.9.3 | Apache-2.0 |

The optional Rust worker uses the standard library. The Python helpers use the standard library. No node_modules, Python interpreter or compiled Rust binary is included.

## Local model files

The numeric parameters were fitted for Synklix. The files are small ranking and prediction models. They do not contain a provider's language model. Verify the [SHA-256 values](models/checksums.json) with `npm run check`.

- **synthesis** ranks arithmetic operations using generated examples.
- **ranker73** scores source windows using lexical and structural features from historical public-code tasks.
- **optimizer74** estimates risk from 880 historical trials. The [validation summary](bench/optimizer74/results.json) records the artifact digest.
- **model75** fits joint outcome probabilities on 851 earlier retrieval responses.
- **model76** fits 63 parameters from 1,186 historical response records covering 300 tasks in 31 repositories. Inputs describe task family, selection strategy, language and context size. Scores do not certify correctness.

The historical source checkouts and provider transcripts are excluded. The standalone benchmark data contain numeric counters, outcomes and anonymous group labels. No right to any upstream repository or training corpus is conveyed.

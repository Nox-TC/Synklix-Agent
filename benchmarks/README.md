# Context selection measurements

These are two internal studies run on 14 December 2026 with DeepSeek Flash. They use distinct public repositories and fixed question templates. They do not measure independent adoption, complete project development or Codex billing.

## Recount offline

Run `npm run bench`. The [counter](recount.js) reads [700 paired measurements](measurements.json). Every row has a panel label, anonymous repository group, task family and one array per method. Array values are exact-match flag, input tokens, output tokens and full reread flag. Counts include the initial request and any reread. The stored outcomes support arithmetic checks. Without original source and provider responses they cannot independently establish whether each grade was correct.

We used identical prompts across methods except for the source view. Each trial allowed one optional full reread. A missing statement stayed hidden. We rotated the starting method and counted incorrect answers and retries. The normalized price uses $0.15 per million input tokens and $0.60 per million output tokens. Divide total cost by correct answers and multiply by 1,000. The estimate excludes cache discounts, local computation and labor.

| Panel | Method | Exact | Tokens | Full rereads | USD per 1,000 correct |
| --- | --- | ---: | ---: | ---: | ---: |
| Original · 40 repos | Full | 435/500 | 1,227,131 | 4 | 0.429 |
| Original | 7.4 | 413/500 | 624,093 | 5 | 0.233 |
| Original | 7.5 | 404/500 | 467,508 | 11 | 0.180 |
| Original | Initial 7.6 | 405/500 | 375,809 | 15 | 0.146 |
| Follow-up · 22 other repos | Full | 163/200 | 493,805 | 0 | 0.461 |
| Follow-up | 7.4 | 154/200 | 220,853 | 1 | 0.222 |
| Follow-up | 7.5 | 148/200 | 166,244 | 5 | 0.176 |
| Follow-up | Guarded 7.6 | 166/200 | 239,924 | 2 | 0.223 |

The original policy lost 36 masked answers and gained six lookup and dependency answers. This motivated the guard. On new tasks the guarded variant saved 51.4% of tokens and 51.6% per correct answer versus full input. In the follow-up, all 70 masked prompts were identical between full and guarded input, yet three correctness outcomes differed. The paired 95% repository bootstrap interval for the overall accuracy difference was −1.96 to +5.10 percentage points. The apparent improvement is inconclusive.

A separate study of ten small Python applications always passed complete source snapshots on the first attempt for each stage. It cannot establish a compression benefit. The original policy passed six of ten historical behavioral repair tasks versus nine with full context. The guard now retains full source for recognized edit requests. No new behavioral accuracy claim is made for that change.

## Try a local comparison

Run `npm run demo` to inspect first delivery, a repeated acknowledged read and an independent reviewer. To contribute a real-world result, use the [feedback form](https://github.com/Nox-TC/Synklix-Agent/issues/new/choose) and omit sensitive material.

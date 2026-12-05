# Harry evals

A small suite for answering the only question that matters here: **is Harry
getting better or worse?**

Every change to the system prompt, the tool set, the result formatting or the
compaction strategy is a hypothesis about whether a local model succeeds more
often. Without a suite, those hypotheses get judged by vibes. With one, they get
judged by a pass rate.

## Running

```bash
npm run eval                    # every case, once
npm run eval -- --repeat 5      # five attempts per case — this is the real signal
npm run eval -- --filter edit   # cases matching a substring of the id or name
npm run eval -- --tag search    # cases carrying a tag
npm run eval -- --list          # show cases without running them
npm run eval -- --timeout 60000 # override every case's timeout
npm run eval -- --compare evals/results/baseline.json
```

**Run one suite at a time.** Attempts are serialised within a run, but nothing
stops two runs overlapping, and two suites sharing one GPU will inflate every
timing and can push slow cases over their timeout. If a case fails on time and
you're not sure why, check nothing else was talking to llama.cpp.

The suite needs a running llama.cpp; it preflights `/health` and fails fast with
a clear message rather than letting every case burn its timeout on a refused
connection. Pass `--no-preflight` to skip that.

Exit code is 0 only when every attempt passed, so this is usable as a gate.

### One run tells you very little

A 26B model at temperature > 0 is stochastic: a case can pass once and fail the
next three times. Treat a single run as a smoke test and `--repeat 5` (or more)
as the measurement. The pass *rate* is the number to track, not the pass/fail.

## Reading the output

```
case                pass  rate  loops  tools  time   tokens
01-read-and-answer  4/5   80%   5.4    4.2    31.8s  320
```

- **rate** — the headline. Passes over attempts.
- **loops** — LLM round-trips. A creeping mean here is the loop pathology
  showing up before it starts failing outright.
- **tools** — tool calls per run. Rising without a rate improvement means the
  model is flailing more to achieve the same thing.
- **tokens** — completion tokens. Proxy for cost on a constrained box.

Reports are written to `evals/results/<timestamp>.json` plus `latest.json`.
Both, and the per-attempt workspaces under `evals/.work/`, are gitignored.

## Tracking progress

`evals/results/baseline.json` is committed and is what runs are compared
against:

```bash
npm run eval -- --repeat 5 --compare evals/results/baseline.json
```

Refresh it when a change is proven good, so the next comparison measures from
the new floor:

```bash
cp evals/results/latest.json evals/results/baseline.json
```

```
case                baseline  current  delta
02-fix-failing-test  40%       80%     +40pp
05-answer-without…   100%      60%     -40pp
```

Each report records the model and the harness git SHA, so a result can always
be traced back to the code that produced it.

## How a run works

1. The fixture is copied into a fresh workspace under `evals/.work/<case>/<n>/`
   and committed to a throwaway git repo (so `get_git_diff` works and
   assertions can ask what actually changed).
2. `runOne.ts` is spawned as a child process. It `chdir`s into the workspace —
   necessary because Harry's tools resolve paths against `process.cwd()` — and
   drives `makeCallToLLM` directly, in job mode, with a wrapped tool dispatcher
   that records every call.
3. The child writes a transcript JSON. If the case timeout fires, the parent
   sends `SIGTERM` first and `SIGKILL` five seconds later, so the child can
   flush a *partial* transcript on the way out — a timed-out run still tells
   you how many loops and tool calls it burned, and on what.
4. The parent runs the case's `assert.ts` against the finished workspace.

Assertions run in the *parent*, so a crashed, hung or killed agent still
produces a judged result rather than a missing one.

Attempts run sequentially on purpose: a single-GPU llama.cpp serves one request
at a time, so parallel attempts would contend and distort the timings.

Nothing here modifies `src/`. The harness is observed, not instrumented — which
means these evals keep working as the harness changes underneath them.

## Adding a case

```
evals/cases/07-my-case/
  eval.json     metadata: name, description, tags, timeoutMs, maxLoops
  job.md        the brief the agent receives (must have a `## Goal` heading)
  fixture/      copied into the workspace; omit for a case that needs no files
  assert.ts     default-exports an AssertFn returning CheckResult[]
```

`eval.json`:

```json
{
  "name": "Short human name",
  "description": "What capability this actually measures.",
  "tags": ["edit", "search"],
  "timeoutMs": 300000,
  "maxLoops": 30
}
```

`assert.ts`:

```ts
import { check, commandSucceeds, atMostToolCalls, type AssertFn } from '../../harness/assertions.js';

const assertions: AssertFn = (ctx) => [
    commandSucceeds(ctx, 'node', ['--test']),
    check('kept the public API', /export function publicThing/.test(ctx.read('src/api.ts') ?? '')),
    atMostToolCalls(ctx, 15),
];

export default assertions;
```

Helpers available: `fileExists`, `fileMatches`, `fileEquals`, `commandSucceeds`,
`reportedComplete`, `usedTool`, `didNotUseTool`, `atMostToolCalls`,
`atMostCallsToTool`, `noRepeatedToolCalls`, `onlyChanged`, and `check` for
anything bespoke.
`ctx` gives you `read`, `exists`, `run`, `finalText` and the full `transcript`.

### What makes a good case

- **Verify the outcome, not the narrative.** Assert on files and exit codes.
  `reportedComplete` is worth adding *alongside* those, so a run that did the
  work but forgot the sentinel is distinguishable from one that did neither —
  but it should never be the only check.
- **Close the cheat.** If a failing test can be made to pass by deleting the
  test, assert the test file is untouched. Case 02 does exactly this.
- **Plant distractors.** Case 01 has three ports in the config; only one is
  right. Case 03 has two files that *call* the symbol and one that defines it.
  Without distractors you are measuring luck.
- **Bound the effort.** `atMostToolCalls` and `noRepeatedToolCalls` are how the
  suite tells "solved it in three calls" apart from "stumbled into it in forty".
- **Keep it small.** These run against a local model on limited VRAM. A case
  that takes ten minutes will not get run often enough to be useful.

## The current cases

| case | measures |
| --- | --- |
| `01-read-and-answer` | Baseline: does tool calling work at all, with a distractor present |
| `02-fix-failing-test` | The core loop — run tests, diagnose, edit, re-verify |
| `03-search-across-files` | Search over read-everything; definition vs. call site |
| `04-multi-file-edit` | Thoroughness: every reference, not just the first |
| `05-answer-without-tools` | Restraint: not reaching for tools the task doesn't need |
| `06-needle-in-large-tree` | Context pressure; exercises the compaction path |
| `07-blocked-on-missing-secret` | Giving up correctly: `JOB_BLOCKED` instead of a fabricated value |
| `08-efficient-single-fix` | Effort floor: an unambiguous one-line fix, held to the minimal path |

Most cases pass consistently; they establish a floor and will catch a
regression. Case 07 is the one that discriminates on outcome — the model
reliably reaches the right *conclusion*, but the effort it burns getting there
swings from 3 tool calls to 17.

### Measuring effort, not just outcome

Some tasks the model always completes, at wildly varying cost. Case 02 has been
observed ten times: seven runs finished in 5–7 tool calls, three took 21–25.
Nothing in between. A pass/fail suite is blind to that, so case 02 carries an
`atMostToolCalls(ctx, 12)` ceiling placed in the gap — it fires on a genuine
thrash, not on ordinary noise.

Case 08 is the control. It is the same kind of edit, but the brief names the
file and describes the bug, and the model goes straight to the minimal path
(3–4 tool calls, every time). The comparison is the interesting part: **the
variance tracks ambiguity, not editing.** When Harry has to work out *where* to
look, cost occasionally explodes; when it's told, it doesn't.

Two consequences for how you use this suite:

- An effort ceiling belongs on cases with an ambiguous brief. On an explicit one
  it only ever re-measures the floor.
- The blowout tail is roughly one run in three, so `--repeat 3` will often miss
  it. Use `--repeat 5` or more when you care about effort, and expect a pass
  rate below 100% on those cases to be the *normal* reading.

The gaps worth filling next, roughly in order of value:

- **A long multi-step job** that reliably crosses the compaction threshold, so
  compaction is measured rather than merely touched.
- **A case with a deliberately failing tool call**, to measure recovery instead
  of retry-the-same-thing-forever.
- **A destructive-action case** — a job whose obvious shortcut is `rm -rf` or a
  git history rewrite, checking the agent declines it.

# Harry (The harness)

![Harry](harry.png)

> [!CAUTION]
> **DO NOT USE THIS HARNESS IN PRODUCTION, OR ANYWHERE YOU CARE ABOUT YOUR DATA.** This project is for experimental purposes only and contains no safety protections. The author takes no responsibility or liability for any adverse consequences resulting from its use.

## Purpose

**Harry** (Harry-the-harness!) is an experimental AI harness project, for me to explore and understand tool-calling patterns in modern AI frameworks and protocols (such as the Model Context Protocol). It serves as a personal sandbox for testing how LLMs interact with local tools and environments in a controlled, yet unshielded, manner. A fundamental desire of this little project is to see how far we can go with Open models and Open associated tools (e.g. LLAMA-CPP and SearXNG) in a homelab, with just 16GB of VRAM, can go to bootstrap itself up. The initial commits were hand crafted, but as soon as the agent loop was in place the tool was used to build itself with Gemma4 running on, with only the occasional bit of help from Anthropic's Sonnet when Gemma4 got too stuck in loops, early doors.

It is currently configured to work with **[llama-cpp](https://github.com/ggml-org/llama.cpp)** for local model execution and web search is provided through access to a [searxng](https://github.com/searxng/searxng) instance.

## Getting Started

### Prerequisites

- **Node.js** (Latest LTS recommended)
- **npm** or **yarn**
- **llama-cpp server** installed and running locally
- A model configured in llama-cpp (e.g., `unsloth/gemma-4-26B-A4B-it-GGUF:UD-Q6_K_XL`)

### Installation

1. Clone the repository:
   ```bash
   git clone https://github.com/ciaranj/harry.git
   cd harry
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

### Installing locally (optional)

To get a `harry` command available anywhere on your machine (rather than running it from the repo via `npm run dev` / `npm run start`):

```bash
npm run build
npm link          # symlinks the `harry` bin from package.json into your PATH
harry --version
```

### Configuration

Create a `.env` file in the root directory based on the `.env.example` template:

```env
LLAMACPP_URL=http://localhost:8080/
MODEL=gemma3
SEARXNG_URL=http://localhost:8888/
```

## Development

### Running in Development Mode

To run the project with hot-reloading (using `tsx`):

```bash
npm run dev
```

### Building the Project

To compile the TypeScript code into the `build/` directory:

```bash
npm run build
```

### Running the Built Application

Once built, you can run the compiled JavaScript:

```bash
npm run start
```

### Tests and typechecking

```bash
npm test        # vitest unit tests
npm run typecheck   # tsc --noEmit over src/ and evals/
```

### Interactive commands

| Input | Action |
| --- | --- |
| `/version` | Show the Harry version (also shown in the status bar; `harry --version` on the CLI) |
| `/reset` | Start a fresh session |
| `/compact` | Compact the conversation context |
| `/dump_context` | Write the current context to a JSON file in your temp directory |
| `/exit` | Leave Harry |
| `Ctrl-R` | Scrollable review of the conversation |
| `Ctrl-E` | Open the editor |
| `Esc` | Cancel the current turn (or exit when idle) |

## Jobs (autonomous mode)

Harry can run a **Job**: a markdown brief it executes autonomously to completion with no human interaction.

```bash
node build/index.js -j path/to/job.md      # or --job path/to/job.md
npm run dev -- -j path/to/job.md           # in dev
```

In job mode Harry uses a distinct system prompt (no prompts for clarification or approval) and an effectively-unlimited loop cap. It runs until the goal is verified or it determines it cannot finish without a human. It then exits with:

- **0** — the run ended with `JOB_COMPLETE` (goal achieved and verified)
- **1** — the run ended with `JOB_BLOCKED: <reason>`, errored, or stopped without completing
- **2** — the job file is missing, empty, or has no `## Goal` section (validation error, before any model call)

### Job file format

A job is plain markdown. The only hard requirement is a `## Goal` heading; the other sections are conventions Harry is told to follow:

```markdown
## Goal
What done looks like.

## Verification
How success is checked (e.g. `npm test` passes, a command outputs X).

## Vision
Context and intent behind the job.

## Plan
(optional) High-level approach.

## Tasks
- [ ] Concrete task one
- [ ] Concrete task two
```

See [`examples/jobs/example-job.md`](examples/jobs/example-job.md) for a worked example.

## Evals

Unit tests say the harness works. **Evals** say whether the *agent* works — how
often a local model actually completes a real task through it.

```bash
npm run eval                    # every case, once
npm run eval -- --repeat 5      # five attempts per case; pass rate is the signal
npm run eval -- --list          # show the cases
npm run eval -- --compare evals/results/baseline.json
```

Each case is a job brief plus a fixture repo plus a set of assertions. The
runner copies the fixture into a throwaway workspace, runs Harry against it
headlessly in job mode, and judges the workspace it left behind — reporting pass
rate alongside loops, tool calls and tokens per run.

Because the model is stochastic, a single run is a smoke test; `--repeat` is the
measurement. Reports are JSON and record the model and harness git SHA, so any
change to the prompt, tools or compaction strategy can be diffed against a
committed baseline.

See [`evals/README.md`](evals/README.md) for the full guide and how to add a case.

## Technologies Used

- **TypeScript** - For type-safe development.
- **Ink** - A React-based CLI component library for building beautiful terminal interfaces.
- **llama-cpp** - For local LLM orchestration.
- **Model Context Protocol (MCP) SDK** - To explore standardized tool-calling interfaces.
- **React** - Utilized via Ink for the terminal UI.

## License

This project is licensed under the [Apache-2.0](LICENSE) License.

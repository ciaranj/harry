# TODO — Harry Harness

> Single source of truth for the backlog. Re-triaged against `19b0a54` (supersedes
> the old TODO.md and latesttodods.md). Rule going forward: when an item is fixed,
> move it to Done with the commit SHA, and pin safety properties with contract tests
> so the docs can't rot silently.

---

## Open decisions (need a call before implementation)

### Read-boundary policy — unrestricted reads vs. confinement
Writes are confined to the working directory (`resolveCanonicalPath` in
`src/tools/filesystem/shared.ts`), but **reads are not**: `readFiles`,
`searchInFiles`, `findFile`, and `getFileTree` will happily read `~/.ssh`, and
`fetchUrl`/`searchWeb` are unrestricted — a clean exfiltration path (read secret →
POST it out). Options:
- Confine reads to cwd too (breaks reading system files for legitimate debugging).
- Keep reads open, but document it explicitly and make guardrail `deny` rules
  actually apply to read targets (today `neutral` = allow everywhere).
Pick one, write it down, then implement. Until then: "reads are unrestricted by
design; guardrails are the only control" is the honest description.

### Bash tool — gating approach
Biggest capability gap: the job prompt tells the agent to run tests/lint/build and
it can't. But "chroot to cwd" (old proposal) is not a real safety property — a child
process with cwd set can still `rm -rf ~` or hit the network, and a
model-self-reported `dangerous: boolean` flag is not a control either. Options, in
preference order:
1. Gate behind ADR-001 permission grants (interactive approval; default-deny in
   job mode).
2. Run evals/CI in a container — the realistic isolation layer.
3. Command allowlist as a stopgap.
Interface sketch worth keeping: `{ command, timeout? (default 30s), maxBuffer?
(default 5MB) }`, `spawn` with arg array (no shell interpolation), no `cwd` escape.

---

## P1 — High priority

### AbortSignal sweep
`ToolCallContext.abortSignal` is checked only by `runPython`, `fetchUrl`, and
`searchWeb`. Add `ctx?.abortSignal` checks to the filesystem tools (between file
operations in `readFiles`, per-match in `searchInFiles`/`findFile`) and thread it
into spawned processes. Mechanical; matters most once a long-running tool (bash)
exists.

### ADR-001 permission grants → bash tool
The migration framework is fixed (`ecab3cf`), so v1→v2 permission migrations can
now be written. Implement the permission model the ADR describes, then land the
bash tool behind it (see decision above).

### Web tool retries
`fetchUrl`/`searchWeb` have no retry/backoff (the LLM client does). Add bounded
retries for transient failures (5xx, network errors) honoring abortSignal.

---

## P2 — Medium priority

### Total-generation cap for LLM streams (optional follow-on)
The SSE idle watchdog (`269afe5`) bounds *silence*, not total generation time — a
server dribbling one token every 119s still runs forever. Consider a max wall-clock
per turn, off by default.

### Standardize tool result types
Tools return wildly different shapes (`{success, content}` vs `{success, matches,
truncated}` vs …). Unify on `{ success: boolean; output?: string; error?: string;
...extensions }`. Breaking change: do it in one pass with contract tests and an
eval `--compare` against a recorded baseline.

### Compaction follow-ups (from docs/compaction-review.md, remaining)
- No *total* payload budget enforced after compaction: the trigger reads the
  previous turn's `contextSize` stat, so a payload can still be over budget
  post-compaction. Enforce a byte/token budget in `buildLLMPayload` (or right
  before the request).
- Cosmetic: the UI `history_compacted` event content is static
  (`'Earlier history compacted'`) with no counts — the model-visible notice has
  them, so this is display-only.
- Stale comment + dead branch in the `/compact` handler (`src/ui/App.tsx`):
  "strategy gates on history length" is no longer true; the "Compaction skipped"
  branch is unreachable.

### Scratchpad / working-memory tool
Lightweight notes/plans area with a location convention (e.g. `.h/scratch/`),
rather than abusing `writeToFile`. Most useful in job mode — measure with eval
cases 04/08 before/after.

### `stat` tool
File size, mtime, permissions, isFile vs isDir — lets the agent decide before
reading.

### Session size limits
Cap session file size / auto-truncate oldest messages. Interacts with compaction
(tail byte cap, `f5ecd90`) — revisit after the read-boundary decision.

---

## P3 — Low priority

### Task/todo tracking tool
The old docs claimed the prompt references `TodoWrite` — it doesn't anymore (it
says "task tracker (if available)"). Still useful as a real tool, especially for
job mode. Lower priority than the docs claimed.

### Configurable readFiles max bytes
`MAX_BYTES = 20KB` is hard-coded. The `appConfig.getInt` pattern already exists.

### `list_dir`, `glob` tools
Fast directory listing without tree formatting; pattern-based search simpler than
findFile. Both partially covered by `findFile`/`getFileTree` — validate the need
first.

### Tool introspection
List available tools + schemas at runtime. Becomes relevant with MCP integration.

### Working-directory reporting
No filesystem tool reports the cwd; the agent can't know what "relative" means.

### Nit: `DEFAULT_IGNORE_PATTERNS` contains `'.h'` with no explanation
Verified: this is almost certainly *intentional* — sessions live in `.h/sessions`
(`SESSIONS_ROOT`), so excluding `.h` keeps the harness's own state out of
search/tree results. It reads like a typo though; add a comment saying so (and a
test pinning it, so nobody "fixes" it by deleting the entry).

### Housekeeping
- Root `job.md` (weather toy job) probably belongs in `examples/`.

---

## Done (recent — kept for context, prune freely)

| Item | Commit |
|---|---|
| Live TPS during reasoning + `SENDING (Ns)` elapsed indicator | `19b0a54` |
| Config migration framework (version windows, owned version field, legacy tolerance) | `ecab3cf` |
| SSE stream idle watchdog (`LLM_STREAM_IDLE_TIMEOUT_MS`); eval dead runs can't pass vacuously | `269afe5` |
| Compaction: model-visible notice, self-describing placeholders, tail byte cap, output GC | `f5ecd90` |

Done earlier (pre-session, verified against HEAD):

- `searchInFiles` / `getGitDiff` command injection — `spawn` arg arrays, no shell
- Path validation for `writeToFile` / `replaceContent` / `readFiles` (`resolveCanonicalPath`, cwd + symlink resolution)
- `runPython` timeout + output caps
- `findFile` depth limit + symlink-cycle detection
- `DEFAULT_IGNORE_PATTERNS` + `shouldExclude` shared across tree/search/find
- `searchInFiles` `literal` flag, `--exclude-dir`, binary skip, stderr surfacing
- LLM client retry/backoff with partial-stream rollback (`fcc3010` et al.)
# Compaction review — message stream legibility

Review of how this harness compacts conversation history and how the messages it
produces are visible to the model (and to the user). Originally reviewed against
the pre-`f5ecd90` code; **updated against `19b0a54`** with status annotations.
Files: `src/core/compaction.ts`, `src/core/llm.ts`, `src/core/session.ts`,
`src/utils.ts`, `src/core/types.ts`, `src/ui/App.tsx`,
`src/tools/system/retrieveToolOutput.tsx`.

## How it works (current)

- `src/core/llm.ts` runs the tool-call loop. After each iteration,
  `persistAndCompact()` calls `compactionStrategy.shouldTrigger(store)`:
  `stats.contextSize > threshold (default 0.8) * maxContextSize (262144)`,
  read from the previous turn's reported context size.
- On trigger (or manual `/compact`), `RunningMemoryStrategy.doCompaction()`:
  1. `onProgress('start')` — the UI appends a `compaction_start` event.
  2. Lazy GC: externalized `.txt` outputs older than
     `COMPACTED_OUTPUT_TTL_DAYS` (default 7) are collected from the session's
     `compacted_tool_outputs` directory.
  3. Finds the boundary at the `recentTurns`-th-to-last `assistant` message, then
     moves older assistant turns into the compressed region while the tail stays
     over `maxRecentTailBytes` (default 32768, env-tunable, `<= 0` disables). The
     last assistant turn is never compacted.
  4. Compresses everything before the boundary:
     - assistant `reasoning_content` is dropped (`tool_calls` are **preserved** —
       stripping them used to orphan tool results and stall the loop);
     - tool outputs larger than `maxToolOutputSize` (2000 bytes) are replaced with
       a self-describing placeholder:
       `[Externalized to session context → <tool> output, <N> bytes → use retrieve_tool_output("<id>") to retrieve]`;
     - prior `[Compaction notice]` messages are dropped; other system messages pass
       through;
     - earlier inline events (resets, prior markers) collapse into one
       `history_compacted` event.
  5. Inserts a model-visible `[Compaction notice]` system message at the front of
     the compressed region when the compaction actually changed something the
     model would notice (messages dropped, reasoning stripped, outputs
     externalized). The notice states what happened and how to use
     `retrieve_tool_output("<id>")`. Superseded notices are replaced, not stacked.
  6. Splices `[notice?, ...compressed, ...recentMessages]` into the store;
     `onProgress('complete')` patches the start event in place via
     `store.updateLastEvent`.

- `buildLLMPayload()` (`src/utils.ts`) strips all `role: 'event'` messages before
  sending. The compaction notice is a persisted `role: 'system'` message and **is**
  sent — the model now learns that history was compacted, with counts and
  retrieval instructions.

## Status of the original findings

| # | Finding | Status |
|---|---------|--------|
| 1 | No compaction notice reaches the model | **Fixed** `f5ecd90` — `[Compaction notice]` system message at the compressed-region boundary |
| 2 | Placeholder underspecified (no tool/size) | **Fixed** `f5ecd90` — names the source tool and byte count; legacy prefix kept so placeholders are never re-externalized |
| 3 | Mixed fidelity with no uniform rule | **Mostly fixed** — placeholder size makes the 2KB-vs-1999B distinction visible to the model; reasoning-drop is now announced by the notice |
| 4 | Unbounded recent tail | **Fixed** `f5ecd90` — `maxRecentTailBytes` byte cap, never compacting past the last assistant turn |
| 5 | Stale trigger signal | **Open** — see below |
| 6 | Static `history_compacted` content | **Mostly fixed** — the model gets counts via the notice; the UI `history_compacted` event content is still `'Earlier history compacted'` with no counts |

Original "Bugs found" — all resolved, mostly by an earlier refactor:

- Stale `onProgress` after manual `/compact`: the handler no longer reassigns the
  strategy's callback; completion is patched via `store.updateLastEvent`.
- `result?.contextMdPath` read before assignment: `result` is now used strictly
  after `await doCompaction` returns.
- Stale "new summary messages with new IDs" comment: removed.
- `recentTurns` docstring drift and the `realCount <= recentTurns * 4` guard
  mismatch: guard removed entirely (size decisions live in `shouldTrigger`;
  regression tests pin this).

## Open items

1. **Stale trigger signal.** The trigger still reads the previous turn's
   `contextSize` stat, and nothing enforces a total payload budget after
   compaction — a payload can still be over budget post-compaction (compaction
   reduces, it doesn't guarantee). Enforcing a byte/token budget in
   `buildLLMPayload` (or immediately before the request) would close this. Tracked
   in `TODO.md` under "Compaction follow-ups".
2. **Static `history_compacted` event content.** Minor: the UI event says
   `'Earlier history compacted'` with no counts. The streamed notification and the
   model-visible notice both carry real numbers now, so this is cosmetic.
3. **Stale comment in the `/compact` handler** (`src/ui/App.tsx`): "The strategy
   gates on history length and returns {} without emitting events when there's too
   little to compact" — that gate was removed (doCompaction now always runs and
   always returns a `contextMdPath`, so the "Compaction skipped" branch is
   effectively dead). Fix the comment or the branch.

## Verification

`src/core/compaction.test.ts` pins all of the above: 34 tests including the
notice lifecycle (insert/replace/supersede), placeholder naming, tail-cap
semantics (including the never-compact-past-last-assistant invariant), GC TTL,
tool_call pairing, and the always-emit behavior for small histories.
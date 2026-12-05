# Compaction review — message stream legibility

Review of how this harness compacts conversation history and how the messages it
produces are visible to the model (and to the user). Reviewed against
`src/core/compaction.ts`, `src/core/llm.ts`, `src/core/session.ts`,
`src/utils.ts`, `src/core/types.ts`, `src/ui/App.tsx`, and
`src/tools/system/retrieveToolOutput.tsx`.

## How it works (short version)

- `src/core/llm.ts` runs the tool-call loop. After each iteration,
  `persistAndCompact()` calls `compactionStrategy.shouldTrigger(store)`
  (`src/core/compaction.ts:64`). The trigger is a **stale, count/size heuristic**:
  `stats.contextSize > threshold (default 0.8) * maxContextSize (262144)`,
  read from the previous turn's reported context size.
- On trigger (or manual `/compact`), `RunningMemoryStrategy.doCompaction()`
  (`src/core/compaction.ts:72`):
  1. `onProgress('start')` — the UI appends a `compaction_start` event.
  2. Finds the boundary at the `recentTurns`-th-to-last `assistant` message
     (`src/core/compaction.ts:88-98`).
  3. Compresses everything before the boundary (`src/core/compaction.ts:130-180`):
     - assistant `reasoning_content` and `tool_calls` JSON are **deleted**;
     - tool outputs larger than `maxToolOutputSize` (2000 bytes) are replaced with
       a `[Externalized to session context → use retrieve_tool_output("…") to retrieve]`
       placeholder;
     - tool outputs at or below the limit pass through **verbatim**.
  4. Appends one `history_compacted` event and splices
     `[...compressed, ...recentMessages]` into the store
     (`src/core/compaction.ts:191`).

- `buildLLMPayload()` (`src/utils.ts:24`) strips all `role: 'event'` messages before
  sending to the model. So `compaction_start`, `compaction_complete`, and
  `history_compacted` are UI-only markers. That is the single most consequential
  fact about this design, and it cuts both ways: events stay out of the payload,
  but the model **never learns that history was compacted**.

## Why the messages are confusing to the model

1. **No compaction notice reaches the model.** The `history_compacted` marker,
   the start/complete events, and the `/compact` notification line are all
   UI-only. The model receives a message list that looks continuous: compressed
   content on the left, full-fidelity content on the right, with no marker
   explaining either. The only evidence is indirect — reasoning suddenly absent,
   a tool output replaced by a placeholder.
2. **The placeholder is underspecified.** It says one thing: "retrieve this ID."
   It does not say which tool produced the output, how large it was, whether it is
   needed again, or that the model may be on a tight budget. The only place the
   mechanism is explained is the `retrieve_tool_output` tool description
   (`src/tools/system/retrieveToolOutput.tsx`).
3. **Mixed fidelity with no uniform rule.** Reasoning is always dropped silently;
   a 2 KB-and-one-byte tool output becomes a placeholder while a 1999-byte output
   passes through verbatim. Two nearly identical-looking tool results can be in
   completely different modes with no signal distinguishing them.
4. **Unbounded recent tail.** The split is count-based (`recentTurns`, default 5
   — docstring says 6 at `compaction.ts:70`) with no byte cap. The last 5 assistant
   turns are sent in full fidelity regardless of size. A 100 KB tool output in the
   tail still goes to the model in full, so the promised reduction is not guaranteed.
5. **Stale trigger signal.** The trigger reads the previous turn's `contextSize`,
   computed before this payload is built. The payload may still be over budget
   after compaction, and the compaction is not the thing that keeps the payload
   within budget — the budget is an estimate.
6. **Static `history_compacted` content.** It emits `content: 'Earlier history compacted'`
   with no count of what was compressed, so neither the model nor the user can
   tell how much was dropped. The `/compact` notification line
   (`Compacted: N → M messages`) is better, but it is a one-shot notification that
   scrolls away, not part of the streamed context.

## Bugs found

- **Stale `onProgress` after manual `/compact`** (`src/ui/App.tsx:485-511`). The
  manual handler reassigns `compactionStrategy.onProgress` to a closure capturing
  `preCompactMessageLength` from *that* invocation, and never restores the
  default (memoized at `src/ui/App.tsx:277`) handler. Every auto-compaction after
  one manual compaction uses this stale handler: completion events will show N
  from the stale invocation, and the event's `metadata` will be `undefined`
  (see next item).
- **`result?.contextMdPath` in the `complete` callback is always `undefined`**
  (`src/ui/App.tsx:500`). The callback runs *inside* `doCompaction()`, before
  `result = await compactionStrategy.doCompaction(store)` (line 505) is assigned.
  The `complete` callback therefore reads a stale/undefined `result` every time,
  so the event metadata never carries `contextMdPath`.
- **Stale comment** (`src/ui/App.tsx:507`): "the store holds new summary messages
  with new IDs" — compaction does not create new IDs for preserved messages.
  It mutates contents in place and only adds one `history_compacted` message
  with a new ID.
- **Doc/code drift**: `recentTurns` docstring (`src/core/compaction.ts:70`) says
  "default: 6", code default is 5 (`src/core/compaction.ts:57`).
- **Duplicate guard mismatch**: `realCount <= this.config.recentTurns * 4`
  (`src/core/compaction.ts:76`) counts non-event messages, but the split counts
  `assistant` messages — the guard is a heuristic and not directly tied to what
  the split will preserve.

## Recommendations

1. **Send a compaction notice to the model** — a `role: 'system'` message or a
   boundary preamble before the compressed region, e.g. "N earlier messages were
   compacted: reasoning stripped, tool outputs > 2 KB externalized — use
   `retrieve_tool_output` for any you need."
2. **Make the placeholder self-describing** — include the tool name, byte size,
   and a short summary or ID, so the model can decide whether retrieval is worth
   it.
3. **Anchor the boundary in the payload**, not just the UI — e.g. a system-role
   marker separating the compressed region from the recent tail.
4. **Cap the recent tail by bytes**, not only by count, and enforce the total
   budget in `buildLLMPayload` (or before the payload is sent), rather than
   relying on a stale pre-computed stat.
5. **Restore `compactionStrategy.onProgress`** after the manual `/compact`
   handler (or pass the strategy per call) so auto-compaction after a manual
   compaction uses the correct handler. Fix the `complete` callback's access to
   `result` (capture it after assignment, or patch the event after
   `doCompaction` returns).
6. **Fix the stale comment and the `recentTurns` docstring** to match the code.

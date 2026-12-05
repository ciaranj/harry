import { describe, it, expect } from 'vitest';
import {
    NoOpCompactionStrategy,
    RunningMemoryStrategy,
    CompactionProgressCallback,
    gcExternalizedOutputs,
    COMPACTION_NOTICE_PREFIX,
} from './compaction.js';
import { Message, createMessage } from './types.js';
import { SessionStore } from './session.js';
import { createSession } from './session.js';

function makeMsg(role: Message['role'], content?: string, reasoning?: string, tool_call_id?: string): Message {
    const msg = createMessage({ role, content });
    if (reasoning !== undefined) {
        (msg as Message & { reasoning_content: string }).reasoning_content = reasoning;
    }
    if (tool_call_id !== undefined) {
        msg.tool_call_id = tool_call_id;
    }
    return msg;
}

function makeAssistantWithCall(id: string, name: string, content = ''): Message {
    const m = createMessage({ role: 'assistant', content });
    m.tool_calls = [{ id, type: 'function', function: { name, arguments: '{}' } }];
    return m;
}

function makeStore(sessionId?: string): SessionStore {
    const session = createSession();
    if (sessionId) session.id = sessionId;
    return new SessionStore(session);
}

function makeStoreWithMessages(msgs: Message[], sessionId?: string): SessionStore {
    const session = createSession();
    if (sessionId) session.id = sessionId;
    session.messages = msgs;
    return new SessionStore(session);
}

function makeStoreWithStats(msgs: Message[], contextSize: number, sessionId?: string): SessionStore {
    const session = createSession();
    if (sessionId) session.id = sessionId;
    session.messages = msgs;
    session.stats = { contextSize };
    return new SessionStore(session);
}

describe('NoOpCompactionStrategy', () => {
    it('shouldTrigger always returns false', () => {
        const strategy = new NoOpCompactionStrategy();
        const store = makeStore();
        expect(strategy.shouldTrigger(store)).toBe(false);
    });

    it('doCompaction returns messages unchanged', async () => {
        const strategy = new NoOpCompactionStrategy();
        const expectedMessages = [
            makeMsg('system', 'You are helpful'),
            makeMsg('user', 'Hello'),
            makeMsg('assistant', 'Hi there'),
        ];
        const store = makeStoreWithMessages(expectedMessages);
        await strategy.doCompaction(store);
        const result = store.getMessages();
        expect(result.length).toBe(expectedMessages.length);
        result.forEach((msg, i) => {
            expect(msg.role).toBe(expectedMessages[i].role);
            expect(msg.content).toBe(expectedMessages[i].content);
        });
    });
});

describe('RunningMemoryStrategy', () => {
    it('shouldTrigger returns false when context is below threshold', () => {
        const strategy = new RunningMemoryStrategy({ maxContextSize: 102400, threshold: 0.8 });
        const store = makeStoreWithStats([], 80000);
        expect(strategy.shouldTrigger(store)).toBe(false);
    });

    it('shouldTrigger returns true when context exceeds threshold', () => {
        const strategy = new RunningMemoryStrategy({ maxContextSize: 102400, threshold: 0.8 });
        const store = makeStoreWithStats([], 82000);
        expect(strategy.shouldTrigger(store)).toBe(true);
    });

    it('shouldTrigger respects custom threshold', () => {
        const strategy = new RunningMemoryStrategy({ maxContextSize: 100000, threshold: 0.5 });
        const storeBelow = makeStoreWithStats([], 49000);
        const storeAbove = makeStoreWithStats([], 51000);
        expect(strategy.shouldTrigger(storeBelow)).toBe(false);
        expect(strategy.shouldTrigger(storeAbove)).toBe(true);
    });

    it('doCompaction keeps recent turns with full fidelity', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 2, maxToolOutputSize: 2000, maxContextSize: 102400 });
        const messages: Message[] = [];

        for (let i = 0; i < 10; i++) {
            messages.push(makeMsg('user', `Old question ${i}`));
            messages.push(makeMsg('assistant', `Old answer ${i}`, `Old reasoning ${i}`));
        }
        messages.push(makeMsg('user', 'Recent question'));
        messages.push(makeMsg('assistant', 'Recent answer', 'Recent deep reasoning'));

        const store = makeStoreWithMessages(messages, 'test-session-1');
        await strategy.doCompaction(store);

        const lastMsg = store.getMessages()[store.getMessages().length - 1];
        expect(lastMsg?.role).toBe('assistant');
        expect(lastMsg?.content).toBe('Recent answer');
        expect(lastMsg?.reasoning_content).toBe('Recent deep reasoning');
    });

    it('doCompaction drops reasoning_content from older turns', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 2, maxToolOutputSize: 2000, maxContextSize: 102400 });
        const messages: Message[] = [];

        for (let i = 0; i < 8; i++) {
            messages.push(makeMsg('user', `Old question ${i}`));
            messages.push(makeMsg('assistant', `Old answer ${i}`, `Old reasoning ${i}`));
        }
        messages.push(makeMsg('user', 'Recent question'));
        messages.push(makeMsg('assistant', 'Recent answer', 'Recent deep reasoning'));

        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);

        const olderAssistants = store.getMessages().filter(
            (m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.startsWith('Old answer'),
        );
        expect(olderAssistants.length).toBeGreaterThanOrEqual(6);

        const strippedCount = olderAssistants.filter((m) => m.reasoning_content === undefined).length;
        expect(strippedCount).toBeGreaterThanOrEqual(6);
    });

    it('doCompaction externalizes large tool outputs to per-session context.md', async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const pathMod = await import('node:path');

        const tmpDir = fs.default.mkdtempSync(pathMod.default.join(os.default.tmpdir(), 'compaction-test-'));
        const originalCwd = process.cwd;
        Object.defineProperty(process, 'cwd', { value: () => tmpDir });

        const sessionId = 'test-session-uuid-1234';

        try {
            const strategy = new RunningMemoryStrategy({ recentTurns: 1, maxToolOutputSize: 100, maxContextSize: 102400 });
            const messages: Message[] = [
                makeMsg('user', 'Question'),
                makeMsg('assistant', 'Let me check...'),
                makeMsg('tool', 'x'.repeat(200), undefined, 'tool-call-abc'),
                makeMsg('tool', 'small', undefined, 'tool-call-def'),
                makeMsg('user', 'Follow up'),
                makeMsg('assistant', 'Done'),
            ];

            const store = makeStoreWithMessages(messages, sessionId);
            const result = await strategy.doCompaction(store);

            // Large tool output replaced with reference, role='tool' preserved
            const refMsg = store.getMessages().find((m) => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('Externalized to session context'));
            expect(refMsg).toBeDefined();
            expect(refMsg?.tool_call_id).toBe('tool-call-abc');

            // Small tool output unchanged
            const smallMsg = store.getMessages().find((m) => m.content === 'small');
            expect(smallMsg).toBeDefined();
            expect(smallMsg?.role).toBe('tool');

            // Per-session compacted tool outputs directory created with individual file
            const outputsDir = pathMod.default.join(tmpDir, '.h', 'sessions', sessionId, 'compacted_tool_outputs');
            expect(fs.default.existsSync(outputsDir)).toBe(true);
            expect(result.contextMdPath).toBe(outputsDir);
            // The externalized file uses UUID-based naming
            const outputFiles = fs.default.readdirSync(outputsDir);
            expect(outputFiles).toHaveLength(1);
            const outputFile = pathMod.default.join(outputsDir, outputFiles[0]);
            const outputContent = fs.default.readFileSync(outputFile, 'utf-8');
            expect(outputContent).toContain('x'.repeat(200));
        } finally {
            Object.defineProperty(process, 'cwd', { value: originalCwd });
            fs.default.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('doCompaction preserves tool_call_id on externalized tool messages', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 0, maxToolOutputSize: 10, maxContextSize: 102400 });
        const messages: Message[] = [
            makeMsg('tool', 'large output here beyond limit', undefined, 'tc-123'),
        ];

        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);

        const refMsg = store.getMessages().find(m => m.role === 'tool' && m.tool_call_id === 'tc-123');
        expect(refMsg).toBeDefined();
        expect(refMsg?.content).toContain('retrieve_tool_output');
    });

    it('doCompaction preserves assistant tool_calls so tool results stay paired', async () => {
        // Regression: compaction used to strip tool_calls off older assistant
        // messages and drop pure tool-call turns (empty content) entirely,
        // orphaning the following tool result messages. The corrupted history
        // then stalled the tool loop on the next iteration.
        const strategy = new RunningMemoryStrategy({ recentTurns: 1, maxContextSize: 102400 });

        const assistantWithCall = (id: string, content: string): Message => {
            const m = createMessage({ role: 'assistant', content });
            m.tool_calls = [{ id, type: 'function', function: { name: 'do_thing', arguments: '{}' } }];
            return m;
        };

        const messages: Message[] = [
            makeMsg('user', 'q1'),
            assistantWithCall('tc-1', ''),                       // pure tool call, empty content
            makeMsg('tool', 'result 1', undefined, 'tc-1'),
            assistantWithCall('tc-2', 'let me fix that'),        // content + tool call
            makeMsg('tool', 'result 2', undefined, 'tc-2'),
            makeMsg('user', 'q2'),
            makeMsg('assistant', 'final answer'),                // recent, kept uncompressed
        ];

        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);
        const result = store.getMessages().filter(m => m.role !== 'event');

        // Every tool result must be preceded by an assistant carrying a
        // matching tool_call id — no orphans.
        const advertisedCallIds = new Set(
            result.flatMap(m => m.tool_calls?.map(tc => tc.id) ?? []),
        );
        for (const m of result) {
            if (m.role === 'tool') {
                expect(advertisedCallIds.has(m.tool_call_id!)).toBe(true);
            }
        }

        // The empty-content pure tool-call turn must survive with its tool_calls.
        expect(advertisedCallIds.has('tc-1')).toBe(true);
        expect(advertisedCallIds.has('tc-2')).toBe(true);
    });

    it('doCompaction compacts small histories when older messages exist, regardless of raw message count', async () => {
        // Regression: the old guard (realCount <= recentTurns * 4) skipped
        // compaction for short histories even when the older region held an
        // externalizable tool output. The size decision belongs to the
        // token-based trigger, not a message-count heuristic here.
        const strategy = new RunningMemoryStrategy({ recentTurns: 2, maxToolOutputSize: 100, maxContextSize: 102400 });
        const messages: Message[] = [
            makeMsg('user', 'q0'),
            makeMsg('assistant', 'a0'),
            makeMsg('tool', 'x'.repeat(500), undefined, 'tc-0'),
            makeMsg('user', 'q1'),
            makeMsg('assistant', 'a1'),
            makeMsg('user', 'q2'),
            makeMsg('assistant', 'a2'),
        ];

        const store = makeStoreWithMessages(messages);
        const result = await strategy.doCompaction(store);

        expect(result.contextMdPath).toBeDefined();
        const toolMsg = store.getMessages().find(m => m.role === 'tool' && m.tool_call_id === 'tc-0');
        expect(toolMsg?.content).toContain('retrieve_tool_output');
    });

    it('doCompaction returns early when not enough messages', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 6, maxContextSize: 102400 });
        const messages = [makeMsg('user', 'hi'), makeMsg('assistant', 'hello')];
        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);
        const result = store.getMessages();
        expect(result.length).toBe(messages.length);
        result.forEach((msg, i) => {
            expect(msg.role).toBe(messages[i].role);
            expect(msg.content).toBe(messages[i].content);
        });
    });

    it('doCompaction preserves user messages in older turns', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 1, maxToolOutputSize: 2000, maxContextSize: 102400 });
        const messages: Message[] = [
            makeMsg('user', 'First question'),
            makeMsg('assistant', 'First answer'),
            makeMsg('user', 'Second question'),
            makeMsg('assistant', 'Second answer'),
            makeMsg('user', 'Third question'),
            makeMsg('assistant', 'Third answer'),
        ];

        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);

        const userMessages = store.getMessages().filter((m) => m.role === 'user');
        expect(userMessages).toHaveLength(3);
        expect(userMessages[0].content).toBe('First question');
        expect(userMessages[1].content).toBe('Second question');
        expect(userMessages[2].content).toBe('Third question');
    });

    it('collapses earlier inline events in the compressed range into a single marker', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 1, maxToolOutputSize: 2000, maxContextSize: 102400 });
        const messages: Message[] = [
            { id: 'e1', role: 'event', event: 'reset', content: 'Session reset' },
            makeMsg('user', 'First question'),
            makeMsg('assistant', 'First answer'),
            { id: 'e2', role: 'event', event: 'compaction_complete', content: 'Compacted earlier' },
            makeMsg('user', 'Second question'),
            makeMsg('assistant', 'Second answer'),
            makeMsg('user', 'Third question'),
            makeMsg('assistant', 'Third answer'),
        ];

        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);

        const events = store.getMessages().filter(m => m.role === 'event');
        // Both earlier events collapse into exactly one history_compacted marker.
        expect(events).toHaveLength(1);
        expect(events[0].event).toBe('history_compacted');
        // The recent turn is preserved in full.
        expect(store.getMessages().some(m => m.content === 'Third answer')).toBe(true);
    });

    it('leaves no marker when the compressed range contains no events', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 1, maxToolOutputSize: 2000, maxContextSize: 102400 });
        const messages: Message[] = [
            makeMsg('user', 'First question'),
            makeMsg('assistant', 'First answer'),
            makeMsg('user', 'Second question'),
            makeMsg('assistant', 'Second answer'),
            makeMsg('user', 'Third question'),
            makeMsg('assistant', 'Third answer'),
        ];
        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);
        expect(store.getMessages().some(m => m.role === 'event')).toBe(false);
    });

    it('preserves a start event emitted via onProgress and lets complete patch it in place', async () => {
        // Mirrors the App wiring: onProgress appends/patches inline events on the store.
        const strategy = new RunningMemoryStrategy({ recentTurns: 1, maxToolOutputSize: 2000, maxContextSize: 102400 });
        const messages: Message[] = [
            makeMsg('user', 'First question'),
            makeMsg('assistant', 'First answer'),
            makeMsg('user', 'Second question'),
            makeMsg('assistant', 'Second answer'),
            makeMsg('user', 'Third question'),
            makeMsg('assistant', 'Third answer'),
        ];
        const store = makeStoreWithMessages(messages);
        strategy.onProgress = (phase) => {
            if (phase === 'start') store.appendEvent('compaction_start', 'Compacting…');
            else if (phase === 'complete') store.updateLastEvent(() => ({ event: 'compaction_complete', content: 'Done' }));
        };

        await strategy.doCompaction(store);

        const events = store.getMessages().filter(m => m.role === 'event');
        expect(events).toHaveLength(1);
        expect(events[0].event).toBe('compaction_complete');
        expect(events[0].content).toBe('Done');
    });

    it('doCompaction uses store to resolve compacted outputs path', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 0, maxToolOutputSize: 10, maxContextSize: 102400 });
        const messages: Message[] = [
            makeMsg('tool', 'large output', undefined, 'tc-1'),
        ];

        const sessionId = 'custom-session-id';
        const store = makeStoreWithMessages(messages, sessionId);
        const result = await strategy.doCompaction(store);

        expect(result.contextMdPath).toContain(sessionId);
    });

    it('shouldTrigger works when stats is undefined', () => {
        const strategy = new RunningMemoryStrategy({ maxContextSize: 102400, threshold: 0.8 });
        const session = createSession();
        session.stats = undefined;
        const store = new SessionStore(session);
        // undefined contextSize should not trigger
        expect(strategy.shouldTrigger(store)).toBe(false);
    });

    // -----------------------------------------------------------------------
    // onProgress callback
    // -----------------------------------------------------------------------

    it('emits start phase before processing', async () => {
        const phases: string[] = [];
        const strategy = new RunningMemoryStrategy({
            recentTurns: 0,
            maxToolOutputSize: 10,
            maxContextSize: 102400,
            onProgress: (phase, pct) => phases.push(phase),
        });

        const store = makeStoreWithMessages([
            makeMsg('tool', 'x'.repeat(20), undefined, 'tc-1'),
            makeMsg('tool', 'y'.repeat(20), undefined, 'tc-2'),
        ]);

        await strategy.doCompaction(store);
        expect(phases).toContain('start');
    });

    it('emits complete phase after processing', async () => {
        const phases: (string | undefined)[] = [];
        const strategy = new RunningMemoryStrategy({
            recentTurns: 0,
            maxToolOutputSize: 10,
            maxContextSize: 102400,
            onProgress: (phase, pct) => phases.push([phase, pct]),
        });

        const store = makeStoreWithMessages([
            makeMsg('tool', 'x'.repeat(20), undefined, 'tc-1'),
            makeMsg('tool', 'y'.repeat(20), undefined, 'tc-2'),
        ]);

        await strategy.doCompaction(store);
        const completePhase = phases.find(([p]) => p === 'complete');
        expect(completePhase).toBeDefined();
        expect(completePhase![1]).toBe(100);
    });

    it('calls onProgress in correct order', async () => {
        const order: string[] = [];
        const strategy = new RunningMemoryStrategy({
            recentTurns: 0,
            maxToolOutputSize: 10,
            maxContextSize: 102400,
            onProgress: (phase) => order.push(phase),
        });

        const store = makeStoreWithMessages([
            makeMsg('tool', 'large output here', undefined, 'tc-1'),
        ]);

        await strategy.doCompaction(store);
        expect(order).toEqual(['start', 'complete']);
    });

    it('doCompaction emits phases for small histories — the threshold decision lives in shouldTrigger only', async () => {
        // doCompaction no longer has its own size gate: manual /compact
        // always gets start/complete events (and a no-op is surfaced by the
        // before/after byte summary in the UI), while auto-compaction is
        // gated upstream by shouldTrigger's token check.
        const phases: string[] = [];
        const strategy = new RunningMemoryStrategy({
            recentTurns: 6,
            maxContextSize: 102400,
            onProgress: (phase) => phases.push(phase),
        });

        const store = makeStoreWithMessages([makeMsg('user', 'hi'), makeMsg('assistant', 'hello')]);
        await strategy.doCompaction(store);
        expect(phases).toEqual(['start', 'complete']);
    });

    it('noProgress callback is optional', async () => {
        const strategy = new RunningMemoryStrategy({
            recentTurns: 0,
            maxToolOutputSize: 10,
            maxContextSize: 102400,
        });

        const store = makeStoreWithMessages([makeMsg('tool', 'x'.repeat(20), undefined, 'tc-1')]);
        await strategy.doCompaction(store);
        // Should not throw
        expect(store.getMessages()).toBeDefined();
    });
});

describe('RunningMemoryStrategy — compaction visibility', () => {
    it('inserts a model-visible compaction notice before the compressed region', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 1, maxToolOutputSize: 10, maxContextSize: 102400 });
        const messages: Message[] = [
            makeMsg('user', 'q1'),
            makeAssistantWithCall('tc-1', 'read_files'),
            makeMsg('tool', 'x'.repeat(100), undefined, 'tc-1'),
            makeMsg('user', 'q2'),
            makeMsg('assistant', 'a2'),
        ];

        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);

        const msgs = store.getMessages();
        const notices = msgs.filter(m => m.role === 'system' && m.content?.startsWith(COMPACTION_NOTICE_PREFIX));
        expect(notices).toHaveLength(1);
        // The notice must tell the model how to get externalized content back.
        expect(notices[0].content).toContain('retrieve_tool_output');
        // It sits at the front of the compressed history, before the first
        // compressed user message.
        expect(msgs.indexOf(notices[0])).toBeLessThan(msgs.findIndex(m => m.content === 'q1'));
    });

    it('does not insert a notice when nothing was compressed', async () => {
        // All messages fall inside the recent window; nothing changes.
        const strategy = new RunningMemoryStrategy({ recentTurns: 5, maxContextSize: 102400 });
        const messages: Message[] = [
            makeMsg('user', 'q1'),
            makeMsg('assistant', 'a1'),
            makeMsg('user', 'q2'),
            makeMsg('assistant', 'a2'),
        ];

        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);

        const notices = store.getMessages().filter(m => m.role === 'system' && m.content?.startsWith(COMPACTION_NOTICE_PREFIX));
        expect(notices).toHaveLength(0);
    });

    it('replaces a previous compaction notice on repeated compaction', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 1, maxToolOutputSize: 2000, maxContextSize: 102400 });
        // a1 carries reasoning so the first compaction actually changes
        // something and emits a notice.
        const messages: Message[] = [
            makeMsg('user', 'q1'),
            makeMsg('assistant', 'a1', 'deep thoughts'),
            makeMsg('user', 'q2'),
            makeMsg('assistant', 'a2'),
        ];

        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);
        expect(store.getMessages().some(m => m.content?.startsWith(COMPACTION_NOTICE_PREFIX))).toBe(true);

        messages.push(makeMsg('user', 'q3'), makeMsg('assistant', 'a3'));
        await strategy.doCompaction(store);

        const notices = store.getMessages().filter(m => m.role === 'system' && m.content?.startsWith(COMPACTION_NOTICE_PREFIX));
        expect(notices).toHaveLength(1);
    });

    it('placeholder names the source tool and byte size', async () => {
        const strategy = new RunningMemoryStrategy({ recentTurns: 0, maxToolOutputSize: 10, maxContextSize: 102400 });
        const messages: Message[] = [
            makeMsg('user', 'q'),
            makeAssistantWithCall('tc-9', 'search_in_files'),
            makeMsg('tool', 'y'.repeat(50), undefined, 'tc-9'),
            // Trailing turn so the boundary lands after the tool call —
            // with recentTurns: 0 the boundary sits on the last assistant.
            makeMsg('user', 'q2'),
            makeMsg('assistant', 'done'),
        ];

        const store = makeStoreWithMessages(messages);
        await strategy.doCompaction(store);

        const refMsg = store.getMessages().find(m => m.role === 'tool' && m.content?.includes('Externalized to session context'));
        expect(refMsg).toBeDefined();
        expect(refMsg?.content).toContain('search_in_files');
        expect(refMsg?.content).toContain('50 bytes');
        // The legacy guard prefix must survive so placeholders are never
        // re-externalized on a later compaction.
        expect(refMsg?.content).toContain('[Externalized to session context → ');
    });
});

describe('RunningMemoryStrategy — recent tail byte cap', () => {
    // Four user/assistant turns, each assistant carrying 200 content bytes
    // plus reasoning. recentTurns: 3 keeps the last three turns by count.
    function fourTurnMessages(): Message[] {
        const messages: Message[] = [];
        for (let i = 1; i <= 4; i++) {
            messages.push(makeMsg('user', `q${i}`));
            messages.push(makeMsg('assistant', `a${i}-` + 'x'.repeat(200), `reasoning ${i}`));
        }
        return messages;
    }

    it('compacts tail turns beyond maxRecentTailBytes', async () => {
        const strategy = new RunningMemoryStrategy({
            recentTurns: 3,
            maxRecentTailBytes: 250,
            maxContextSize: 102400,
        });
        const store = makeStoreWithMessages(fourTurnMessages());
        await strategy.doCompaction(store);

        const byContent = (prefix: string) => store.getMessages().find(m => m.content?.startsWith(prefix));
        // The last assistant turn stays in the tail with full fidelity.
        const a4 = byContent('a4-');
        expect(a4?.reasoning_content).toBe('reasoning 4');
        // The third turn was pushed out of the oversized tail into the
        // compressed region, losing its reasoning.
        const a3 = byContent('a3-');
        expect(a3).toBeDefined();
        expect(a3?.reasoning_content).toBeUndefined();
    });

    it('never compacts past the last assistant turn', async () => {
        // Cap so small that even a single-turn tail exceeds it; the tail must
        // still keep the final assistant turn (and everything after it).
        const strategy = new RunningMemoryStrategy({
            recentTurns: 4,
            maxRecentTailBytes: 10,
            maxContextSize: 102400,
        });
        const store = makeStoreWithMessages(fourTurnMessages());
        await strategy.doCompaction(store);

        const msgs = store.getMessages();
        const a4 = msgs.find(m => m.content?.startsWith('a4-'));
        expect(a4?.reasoning_content).toBe('reasoning 4');
        expect(msgs[msgs.length - 1].content).toBe('a4-' + 'x'.repeat(200));
    });

    it('maxRecentTailBytes <= 0 disables the cap (count-based split only)', async () => {
        const strategy = new RunningMemoryStrategy({
            recentTurns: 2,
            maxRecentTailBytes: 0,
            maxContextSize: 102400,
        });
        const store = makeStoreWithMessages(fourTurnMessages());
        await strategy.doCompaction(store);

        const byContent = (prefix: string) => store.getMessages().find(m => m.content?.startsWith(prefix));
        // Count-based: the last two assistant turns keep full fidelity even
        // though the tail far exceeds the (disabled) byte cap.
        expect(byContent('a4-')?.reasoning_content).toBe('reasoning 4');
        expect(byContent('a3-')?.reasoning_content).toBe('reasoning 3');
    });
});

describe('gcExternalizedOutputs', () => {
    it('removes .txt files older than the TTL and keeps fresh ones', async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const pathMod = await import('node:path');

        const dir = fs.default.mkdtempSync(pathMod.default.join(os.default.tmpdir(), 'gc-test-'));
        try {
            const oldFile = pathMod.default.join(dir, 'old.txt');
            const freshFile = pathMod.default.join(dir, 'fresh.txt');
            const notTxt = pathMod.default.join(dir, 'notes.md');
            fs.default.writeFileSync(oldFile, 'old');
            fs.default.writeFileSync(freshFile, 'fresh');
            fs.default.writeFileSync(notTxt, 'keep me');

            const now = Date.now();
            const oldTime = new Date(now - 8 * 24 * 60 * 60 * 1000); // 8 days ago
            fs.default.utimesSync(oldFile, oldTime, oldTime);

            const removed = gcExternalizedOutputs(dir, 7 * 24 * 60 * 60 * 1000, now);

            expect(removed).toBe(1);
            expect(fs.default.existsSync(oldFile)).toBe(false);
            expect(fs.default.existsSync(freshFile)).toBe(true);
            expect(fs.default.existsSync(notTxt)).toBe(true);
        } finally {
            fs.default.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('ttl <= 0 disables collection', async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const pathMod = await import('node:path');

        const dir = fs.default.mkdtempSync(pathMod.default.join(os.default.tmpdir(), 'gc-test-'));
        try {
            const oldFile = pathMod.default.join(dir, 'old.txt');
            fs.default.writeFileSync(oldFile, 'old');
            const ancient = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
            fs.default.utimesSync(oldFile, ancient, ancient);

            const removed = gcExternalizedOutputs(dir, 0);
            expect(removed).toBe(0);
            expect(fs.default.existsSync(oldFile)).toBe(true);
        } finally {
            fs.default.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('missing directory is a no-op', () => {
        expect(gcExternalizedOutputs('/nonexistent/path/for/harry/tests', 1000)).toBe(0);
    });

    it('doCompaction collects expired externalized outputs', async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const pathMod = await import('node:path');

        const tmpDir = fs.default.mkdtempSync(pathMod.default.join(os.default.tmpdir(), 'compaction-gc-'));
        const originalCwd = process.cwd;
        Object.defineProperty(process, 'cwd', { value: () => tmpDir });

        const sessionId = 'gc-session';
        try {
            const outputsDir = pathMod.default.join(tmpDir, '.h', 'sessions', sessionId, 'compacted_tool_outputs');
            fs.default.mkdirSync(outputsDir, { recursive: true });
            const oldFile = pathMod.default.join(outputsDir, 'stale.txt');
            fs.default.writeFileSync(oldFile, 'stale');
            const ancient = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
            fs.default.utimesSync(oldFile, ancient, ancient);

            // outputTtlDays: 1 minute — anything older than a minute goes.
            const strategy = new RunningMemoryStrategy({
                recentTurns: 0,
                maxToolOutputSize: 10,
                maxContextSize: 102400,
                outputTtlDays: 1 / 1440,
            });
            const store = makeStoreWithMessages(
                [makeMsg('tool', 'z'.repeat(50), undefined, 'tc-gc')],
                sessionId,
            );
            await strategy.doCompaction(store);

            expect(fs.default.existsSync(oldFile)).toBe(false);
        } finally {
            Object.defineProperty(process, 'cwd', { value: originalCwd });
            fs.default.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
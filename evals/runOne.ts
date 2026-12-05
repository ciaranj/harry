// Child process: run one eval attempt headlessly and write a transcript.
//
// This drives makeCallToLLM directly rather than shelling out to `harry -j`,
// because the TUI writes alt-screen escapes to stdout and gives us no way to
// count loops or tool calls. Everything here is additive — the harness under
// test is imported unmodified.
//
// It runs as a child process for two reasons: Harry's tools resolve paths
// against process.cwd(), so each attempt needs its own chdir; and a run that
// wedges has to be killable from outside.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { RunTranscript, ToolCallRecord } from './harness/types.js';

interface Args {
    workspace: string;
    out: string;
    maxLoops: number;
}

function parseArgs(argv: string[]): Args {
    const get = (flag: string): string | undefined => {
        const i = argv.indexOf(flag);
        return i >= 0 ? argv[i + 1] : undefined;
    };
    const workspace = get('--workspace');
    const out = get('--out');
    if (!workspace || !out) {
        throw new Error('usage: runOne.ts --workspace <dir> --out <file> [--max-loops N]');
    }
    return { workspace, out, maxLoops: Number(get('--max-loops') ?? 30) };
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));

    // Must happen before any src/ import: AppConfig, the logger and every
    // filesystem tool bind to cwd on first use.
    process.chdir(args.workspace);

    const { makeCallToLLM, createDefaultHttpClient, createDefaultLLMConfig, dispatchTool } =
        await import('../src/core/llm.js');
    const { createSession, SessionStore, JOB_SESSION_PREFIX } = await import('../src/core/session.js');
    const { RunningMemoryStrategy } = await import('../src/core/compaction.js');
    const { loadJob, classifyJobOutcome } = await import('../src/core/job.js');
    const { getLoggerInstance, closeLogger } = await import('../src/core/log.js');
    const { tools } = await import('../src/tools/index.js');
    const { AppConfig } = await import('../src/core/config/index.js');

    const job = loadJob(resolve(args.workspace, 'job.md'));
    const session = createSession(args.workspace, JOB_SESSION_PREFIX);
    const store = new SessionStore(session, args.workspace);
    const sessionLogger = getLoggerInstance(args.workspace).child({ sessionId: session.id, eval: true });

    // Observe tool use without changing dispatch behaviour. Argument text is
    // recorded (truncated) so repeated-call detection can tell "read the same
    // file five times" apart from "read five files".
    const toolCalls: ToolCallRecord[] = [];
    const toolDispatcher = {
        async dispatchTool(name: string, toolArgs: Record<string, unknown>, ctx?: Parameters<typeof dispatchTool>[2]) {
            const started = Date.now();
            let argsPreview: string;
            try {
                argsPreview = JSON.stringify(toolArgs).slice(0, 300);
            } catch {
                argsPreview = '<unserialisable>';
            }
            try {
                const result = await dispatchTool(name, toolArgs, ctx);
                toolCalls.push({ name, ok: true, ms: Date.now() - started, args: argsPreview });
                return result;
            } catch (err) {
                toolCalls.push({
                    name,
                    ok: false,
                    ms: Date.now() - started,
                    args: argsPreview,
                    error: err instanceof Error ? err.message : String(err),
                });
                throw err;
            }
        },
    };

    // stats.tokens is per-turn and resets each round-trip, so accumulate on
    // the reset edge to get a whole-run completion-token count.
    type StatsLike = { tokens?: number; contextSize?: number };
    let turnTokens = 0;
    let totalTokens = 0;
    let contextSize = 0;
    let lastStats: StatsLike = {};
    // setStats is typed as a React dispatcher, so accept both a value and a
    // reducer even though the harness only ever passes a value today.
    const setStats = ((update: StatsLike | ((prev: StatsLike) => StatsLike)) => {
        const next = typeof update === 'function' ? update(lastStats) : update;
        lastStats = next ?? {};
        const t = next?.tokens ?? 0;
        if (t < turnTokens) {
            totalTokens += turnTokens;
            turnTokens = 0;
        }
        turnTokens = Math.max(turnTokens, t);
        contextSize = next?.contextSize ?? contextSize;
    }) as never;

    const startedAt = Date.now();
    let ok = true;
    let error: string | undefined;

    /**
     * Snapshot whatever has happened so far. Called once at the end, and again
     * from the SIGTERM handler when the parent's timeout fires — a killed run
     * that reports nothing tells you only that it was slow, not what it was
     * stuck doing.
     */
    const writeTranscript = (partial: boolean): void => {
        const messages = store.getMessages();
        const finalText = [...messages].reverse().find(m => m.role === 'assistant' && m.content)?.content ?? '';
        const outcome = classifyJobOutcome(finalText);
        const transcript: RunTranscript = {
            ok: ok && !partial,
            partial: partial || undefined,
            error: partial ? 'killed before completion' : error,
            finalText,
            outcome: outcome.event,
            outcomeMessage: outcome.message,
            loops: messages.filter(m => m.role === 'assistant').length,
            toolCalls,
            durationMs: Date.now() - startedAt,
            tokens: totalTokens + turnTokens,
            contextSize,
            model: AppConfig.getInstance().getString('MODEL') ?? 'unknown',
            messages: messages.length,
        };
        mkdirSync(dirname(args.out), { recursive: true });
        writeFileSync(args.out, JSON.stringify(transcript, null, 2));
    };

    // The parent sends SIGTERM before SIGKILL precisely so this can run.
    process.on('SIGTERM', () => {
        try { writeTranscript(true); } catch { /* nothing more we can do */ }
        process.exit(1);
    });

    try {
        await makeCallToLLM({
            client: createDefaultHttpClient(),
            config: createDefaultLLMConfig(),
            toolDispatcher,
            message: job.prompt,
            tools: [...tools],
            setStats,
            store,
            compactionStrategy: new RunningMemoryStrategy(),
            sessionLogger,
            options: { maxLoops: args.maxLoops, systemPrompt: job.systemPrompt },
        });
    } catch (err) {
        ok = false;
        error = err instanceof Error ? err.message : String(err);
    }

    totalTokens += turnTokens;
    turnTokens = 0;

    writeTranscript(false);

    try { await store.persist(); } catch { /* transcript is already written */ }
    try { await closeLogger(); } catch { /* best-effort */ }

    // Always exit 0 on a completed run: whether the *eval* passed is the
    // parent's judgement, made from the transcript and the workspace.
    process.exit(0);
}

main().catch(err => {
    console.error(err instanceof Error ? err.stack : String(err));
    process.exit(1);
});

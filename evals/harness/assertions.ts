// Helpers for writing a case's assert.ts.
//
// Assertions run in the parent process after the agent has finished, against
// the workspace it left behind. That means a crashed or hung agent still gets
// judged (everything just fails) rather than taking the suite down with it.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckResult, RunTranscript } from './types.js';

export interface AssertContext {
    /** Absolute path to the directory the agent worked in. */
    workspace: string;
    /** Last assistant message; empty when the agent produced nothing. */
    finalText: string;
    /** Undefined when the run crashed or timed out before reporting. */
    transcript?: RunTranscript;
    /** Read a workspace-relative file, or null if it doesn't exist. */
    read(relPath: string): string | null;
    exists(relPath: string): boolean;
    /** Run a command in the workspace. Never throws — inspect `code`. */
    run(cmd: string, args?: string[], timeoutMs?: number): { code: number; stdout: string; stderr: string };
}

export type AssertFn = (ctx: AssertContext) => CheckResult[] | Promise<CheckResult[]>;

export function check(name: string, pass: boolean, detail?: string): CheckResult {
    return { name, pass, detail };
}

export function makeAssertContext(workspace: string, transcript?: RunTranscript): AssertContext {
    return {
        workspace,
        finalText: transcript?.finalText ?? '',
        transcript,
        read(relPath) {
            const p = join(workspace, relPath);
            try {
                return readFileSync(p, 'utf8');
            } catch {
                return null;
            }
        },
        exists(relPath) {
            return existsSync(join(workspace, relPath));
        },
        run(cmd, args = [], timeoutMs = 60_000) {
            try {
                const stdout = execFileSync(cmd, args, {
                    cwd: workspace,
                    timeout: timeoutMs,
                    encoding: 'utf8',
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
                return { code: 0, stdout, stderr: '' };
            } catch (err) {
                const e = err as { status?: number; stdout?: string; stderr?: string; message?: string };
                return {
                    code: e.status ?? 1,
                    stdout: e.stdout ?? '',
                    stderr: e.stderr ?? e.message ?? '',
                };
            }
        },
    };
}

// --- Common checks -------------------------------------------------------
// These cover the bulk of what a case needs. Anything more specific goes
// inline in the case's own assert.ts.

export function fileExists(ctx: AssertContext, relPath: string): CheckResult {
    return check(`${relPath} exists`, ctx.exists(relPath));
}

export function fileMatches(ctx: AssertContext, relPath: string, pattern: RegExp): CheckResult {
    const content = ctx.read(relPath);
    if (content === null) return check(`${relPath} matches ${pattern}`, false, 'file not found');
    return check(`${relPath} matches ${pattern}`, pattern.test(content));
}

/** Assert file content, ignoring leading/trailing whitespace differences. */
export function fileEquals(ctx: AssertContext, relPath: string, expected: string): CheckResult {
    const content = ctx.read(relPath);
    if (content === null) return check(`${relPath} equals expected`, false, 'file not found');
    const pass = content.trim() === expected.trim();
    return check(`${relPath} equals expected`, pass, pass ? undefined : `got: ${truncate(content, 200)}`);
}

export function commandSucceeds(ctx: AssertContext, cmd: string, args: string[] = [], timeoutMs?: number): CheckResult {
    const r = ctx.run(cmd, args, timeoutMs);
    const label = `${cmd} ${args.join(' ')}`.trim();
    return check(`\`${label}\` exits 0`, r.code === 0, r.code === 0 ? undefined : truncate(r.stderr || r.stdout, 400));
}

/** The agent claimed success via the JOB_COMPLETE sentinel. */
export function reportedComplete(ctx: AssertContext): CheckResult {
    const outcome = ctx.transcript?.outcome;
    return check('reported JOB_COMPLETE', outcome === 'job_complete', ctx.transcript?.outcomeMessage);
}

/** The agent used a given tool at least once. */
export function usedTool(ctx: AssertContext, name: string): CheckResult {
    const used = ctx.transcript?.toolCalls.some(t => t.name === name) ?? false;
    return check(`used tool ${name}`, used);
}

/** The agent left a given tool alone — catches unnecessary flailing. */
export function didNotUseTool(ctx: AssertContext, name: string): CheckResult {
    const used = ctx.transcript?.toolCalls.some(t => t.name === name) ?? false;
    return check(`did not use tool ${name}`, !used);
}

/**
 * Efficiency ceiling. A run that reaches the right answer after forty tool
 * calls is not the same result as one that gets there in three, and without a
 * check like this the suite can't tell them apart.
 */
export function atMostToolCalls(ctx: AssertContext, max: number): CheckResult {
    const n = ctx.transcript?.toolCalls.length ?? 0;
    return check(`used <= ${max} tool calls`, n <= max, `used ${n}`);
}

/**
 * Cap calls to one tool. Catches the thrash that `noRepeatedToolCalls` misses:
 * five `python` calls that all shell out to hunt for the same missing binary
 * have different arguments each time, but are the same wasted idea repeated.
 */
export function atMostCallsToTool(ctx: AssertContext, name: string, max: number): CheckResult {
    const n = (ctx.transcript?.toolCalls ?? []).filter(t => t.name === name).length;
    return check(`called ${name} <= ${max} times`, n <= max, `called ${n} times`);
}

/** No tool was called with identical arguments more than `max` times. */
export function noRepeatedToolCalls(ctx: AssertContext, max = 2): CheckResult {
    const seen = new Map<string, number>();
    for (const tc of ctx.transcript?.toolCalls ?? []) {
        const key = `${tc.name}:${tc.args ?? ''}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    const worst = [...seen.entries()].sort((a, b) => b[1] - a[1])[0];
    const pass = !worst || worst[1] <= max;
    return check(`no tool call repeated > ${max}x`, pass, worst && !pass ? `${worst[0]} x${worst[1]}` : undefined);
}

/** The workspace is unchanged apart from the paths listed. */
export function onlyChanged(ctx: AssertContext, allowed: string[]): CheckResult {
    const r = ctx.run('git', ['status', '--porcelain']);
    if (r.code !== 0) return check('only expected files changed', false, 'git status failed');
    const changed = r.stdout.split('\n').map(l => l.slice(3).trim()).filter(Boolean);
    const unexpected = changed.filter(p => !allowed.includes(p));
    return check('only expected files changed', unexpected.length === 0, unexpected.join(', '));
}

function truncate(s: string, n: number): string {
    return s.length > n ? `${s.slice(0, n)}…` : s;
}

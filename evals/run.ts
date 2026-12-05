#!/usr/bin/env tsx
// Eval suite runner.
//
// Usage:
//   npm run eval                        run every case once
//   npm run eval -- --repeat 5          five attempts per case (pass rate)
//   npm run eval -- --filter edit       only cases whose id/name matches
//   npm run eval -- --tag compaction    only cases carrying a tag
//   npm run eval -- --list              show cases without running them
//   npm run eval -- --timeout 60000     override every case's timeout
//   npm run eval -- --compare evals/results/baseline.json
//
// Each attempt runs in its own child process against its own workspace, so a
// hung agent can be killed and no case can contaminate another.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeAssertContext, type AssertFn } from './harness/assertions.js';
import { renderComparison, renderReport, summarise } from './harness/report.js';
import type { CheckResult, EvalCase, EvalReport, RunResult, RunTranscript } from './harness/types.js';
import { prepareWorkspace } from './harness/workspace.js';

const EVALS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(EVALS_DIR, '..');
const CASES_DIR = join(EVALS_DIR, 'cases');
const WORK_DIR = join(EVALS_DIR, '.work');
const RESULTS_DIR = join(EVALS_DIR, 'results');

interface Options {
    filter?: string;
    tag?: string;
    /** Override every case's timeout — for tightening a run, or testing the timeout path. */
    timeoutMs?: number;
    repeat: number;
    list: boolean;
    compare?: string;
    out?: string;
    preflight: boolean;
}

function parseOptions(argv: string[]): Options {
    const get = (flag: string): string | undefined => {
        const i = argv.indexOf(flag);
        return i >= 0 ? argv[i + 1] : undefined;
    };
    const timeout = get('--timeout');
    return {
        filter: get('--filter'),
        tag: get('--tag'),
        timeoutMs: timeout ? Number(timeout) : undefined,
        repeat: Math.max(1, Number(get('--repeat') ?? 1)),
        list: argv.includes('--list'),
        compare: get('--compare'),
        out: get('--out'),
        preflight: !argv.includes('--no-preflight'),
    };
}

function discoverCases(): EvalCase[] {
    if (!existsSync(CASES_DIR)) return [];
    return readdirSync(CASES_DIR, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => join(CASES_DIR, d.name))
        .filter(dir => existsSync(join(dir, 'eval.json')))
        .map(dir => {
            const raw = JSON.parse(readFileSync(join(dir, 'eval.json'), 'utf8')) as Partial<EvalCase>;
            const id = dir.split('/').pop()!;
            if (!existsSync(join(dir, 'job.md'))) {
                throw new Error(`eval case '${id}' has no job.md`);
            }
            return {
                id,
                dir,
                name: raw.name ?? id,
                description: raw.description,
                tags: raw.tags ?? [],
                timeoutMs: raw.timeoutMs ?? 300_000,
                maxLoops: raw.maxLoops ?? 30,
                fixture: raw.fixture ?? 'fixture',
                config: raw.config,
            } satisfies EvalCase;
        })
        .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Fail fast with a useful message when llama.cpp isn't up — otherwise every
 * case burns its full timeout on connection refused.
 */
async function preflight(): Promise<string> {
    const { createDefaultLLMConfig } = await import('../src/core/llm.js');
    const config = createDefaultLLMConfig();
    const url = config.getLLMUrl();
    const health = new URL('/health', url).toString();
    try {
        const res = await fetch(health, { signal: AbortSignal.timeout(5000) });
        if (!res.ok && res.status !== 404) {
            throw new Error(`health check returned ${res.status}`);
        }
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`LLM backend not reachable at ${url} (${reason}). Start llama.cpp, or pass --no-preflight.`);
    }
    return config.getModel() || 'unknown';
}

/** Run one attempt: spawn the agent, then judge what it left behind. */
async function runAttempt(evalCase: EvalCase, attempt: number): Promise<RunResult> {
    const workspace = prepareWorkspace(evalCase, WORK_DIR, attempt);
    const transcriptPath = join(workspace, '.eval-transcript.json');
    const logPath = join(workspace, '.eval-run.log');

    const child = spawn(
        join(REPO_ROOT, 'node_modules', '.bin', 'tsx'),
        [
            join(EVALS_DIR, 'runOne.ts'),
            '--workspace', workspace,
            '--out', transcriptPath,
            '--max-loops', String(evalCase.maxLoops),
        ],
        { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });

    // On timeout, give the child a moment to flush a partial transcript before
    // killing it outright — knowing it was 14 tool calls deep in a retry loop
    // is worth far more than knowing only that it was slow.
    const GRACE_MS = 5_000;
    const exit = await new Promise<{ code: number | null; timedOut: boolean }>(resolvePromise => {
        let timedOut = false;
        const hardKill = setTimeout(() => {
            child.kill('SIGKILL');
        }, evalCase.timeoutMs + GRACE_MS);
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
        }, evalCase.timeoutMs);
        child.on('close', code => {
            clearTimeout(timer);
            clearTimeout(hardKill);
            resolvePromise({ code, timedOut });
        });
    });

    writeFileSync(logPath, output);

    let transcript: RunTranscript | undefined;
    if (existsSync(transcriptPath)) {
        try {
            transcript = JSON.parse(readFileSync(transcriptPath, 'utf8')) as RunTranscript;
        } catch { /* leave undefined; assertions will fail accordingly */ }
    }

    let error: string | undefined;
    if (exit.timedOut) {
        error = `timed out after ${evalCase.timeoutMs}ms`;
    } else if (exit.code !== 0) {
        error = `agent exited ${exit.code}: ${output.trim().split('\n').slice(-3).join(' ')}`;
    } else if (transcript && !transcript.ok) {
        error = transcript.error;
    }

    const checks = await runChecks(evalCase, workspace, transcript);

    // A run that didn't complete can never pass, however its checks score:
    // efficiency ceilings ("used <= N tool calls") and "file untouched"
    // checks are vacuously true for an agent that hung or crashed before
    // doing anything. Without this, a dead run can pass a case made up
    // entirely of such checks.
    if (error) {
        checks.push({ name: 'agent run completed', pass: false, detail: error });
    }

    return {
        caseId: evalCase.id,
        attempt,
        workspace,
        transcript,
        checks,
        pass: checks.length > 0 && checks.every(k => k.pass) && !exit.timedOut,
        timedOut: exit.timedOut,
        error,
        logPath,
    };
}

/**
 * Assertions run in the parent, against the finished workspace — so a crashed
 * or killed agent still produces a judged result instead of an absent one.
 */
async function runChecks(evalCase: EvalCase, workspace: string, transcript?: RunTranscript): Promise<CheckResult[]> {
    const assertPath = join(evalCase.dir, 'assert.ts');
    if (!existsSync(assertPath)) {
        return [{ name: 'assert.ts present', pass: false, detail: `missing ${assertPath}` }];
    }
    try {
        const mod = await import(pathToFileURL(assertPath).href) as { default: AssertFn };
        const ctx = makeAssertContext(workspace, transcript);
        return await mod.default(ctx);
    } catch (err) {
        return [{ name: 'assertions ran', pass: false, detail: err instanceof Error ? err.message : String(err) }];
    }
}

/**
 * Read a baseline report for comparison. A baseline is a file a human points
 * at, so it can be missing, truncated, or the wrong JSON entirely — report
 * that plainly rather than dying in the renderer. Returns the report, or a
 * message explaining why it can't be used.
 */
function loadBaseline(path: string): EvalReport | string {
    if (!existsSync(path)) return `no such file: ${path}`;

    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
        return `${path} is not valid JSON (${err instanceof Error ? err.message : String(err)})`;
    }

    const report = parsed as Partial<EvalReport>;
    if (!Array.isArray(report.cases) || !report.totals) {
        return `${path} is not an eval report (no 'cases' array). Generate one with: npm run eval -- --out ${path}`;
    }
    return report as EvalReport;
}

function gitSha(): string {
    try {
        return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    } catch {
        return 'unknown';
    }
}

async function main(): Promise<void> {
    const opts = parseOptions(process.argv.slice(2));
    let cases = discoverCases();

    if (opts.filter) {
        const needle = opts.filter.toLowerCase();
        cases = cases.filter(c => c.id.toLowerCase().includes(needle) || c.name.toLowerCase().includes(needle));
    }
    if (opts.tag) {
        cases = cases.filter(c => c.tags.includes(opts.tag!));
    }
    if (opts.timeoutMs !== undefined) {
        cases = cases.map(c => ({ ...c, timeoutMs: opts.timeoutMs! }));
    }

    if (opts.list) {
        for (const c of cases) {
            console.log(`${c.id.padEnd(28)} ${c.tags.join(',').padEnd(20)} ${c.description ?? c.name}`);
        }
        return;
    }

    if (cases.length === 0) {
        console.error('No eval cases matched.');
        process.exit(2);
    }

    let model = 'unknown';
    if (opts.preflight) {
        try {
            model = await preflight();
        } catch (err) {
            console.error(`harry evals: ${err instanceof Error ? err.message : String(err)}`);
            process.exit(2);
        }
    }

    const startedAt = new Date();
    // Sequential by design: a local single-GPU llama.cpp serves one request at
    // a time, so parallel attempts would just contend and distort timings.
    const summaries = [];
    for (const evalCase of cases) {
        const runs: RunResult[] = [];
        for (let attempt = 1; attempt <= opts.repeat; attempt++) {
            process.stdout.write(`  ${evalCase.id} #${attempt} … `);
            const result = await runAttempt(evalCase, attempt);
            runs.push(result);
            const tools = result.transcript?.toolCalls.length ?? 0;
            process.stdout.write(
                `${result.pass ? 'pass' : 'FAIL'} (${result.transcript?.loops ?? 0} loops, ${tools} tools)\n`
            );
        }
        summaries.push(summarise(evalCase.id, evalCase.name, evalCase.tags, runs));
    }
    const finishedAt = new Date();

    const attempts = summaries.reduce((n, cs) => n + cs.attempts, 0);
    const passes = summaries.reduce((n, cs) => n + cs.passes, 0);
    const report: EvalReport = {
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        model: summaries.find(cs => cs.runs[0]?.transcript?.model)?.runs[0]?.transcript?.model ?? model,
        gitSha: gitSha(),
        repeats: opts.repeat,
        cases: summaries,
        totals: {
            cases: summaries.length,
            attempts,
            passes,
            passRate: attempts === 0 ? 0 : passes / attempts,
            durationMs: finishedAt.getTime() - startedAt.getTime(),
        },
    };

    mkdirSync(RESULTS_DIR, { recursive: true });
    const serialised = JSON.stringify(report, null, 2);

    // The timestamped archive is written unconditionally. `--out` is an extra
    // destination, never a replacement: it is routinely pointed at
    // baseline.json, and if that suppressed the archive then one bad run would
    // overwrite the baseline with nothing to recover from.
    const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
    const archivePath = join(RESULTS_DIR, `${stamp}.json`);
    writeFileSync(archivePath, serialised);
    writeFileSync(join(RESULTS_DIR, 'latest.json'), serialised);
    if (opts.out) writeFileSync(resolve(opts.out), serialised);
    const outPath = opts.out ? `${resolve(opts.out)} (archived at ${archivePath})` : archivePath;

    console.log(renderReport(report));

    if (opts.compare) {
        const baseline = loadBaseline(resolve(opts.compare));
        if (typeof baseline === 'string') {
            console.error(`Cannot compare: ${baseline}`);
        } else {
            console.log(renderComparison(baseline, report));
        }
    }

    console.log(`Report: ${outPath}\n`);
    process.exit(report.totals.passes === report.totals.attempts ? 0 : 1);
}

main().catch(err => {
    console.error(err instanceof Error ? err.stack : String(err));
    process.exit(2);
});

// Report rendering.
//
// Two audiences: a terminal table for the person who just ran the suite, and a
// JSON file that can be diffed against a later run. The comparison view is the
// point of the whole exercise — a single run tells you almost nothing about a
// stochastic model, but a pass-rate delta across runs does.

import type { CaseSummary, EvalReport, RunResult } from './types.js';

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';

const useColour = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string, s: string) => (useColour ? `${code}${s}${RESET}` : s);

export function summarise(caseId: string, name: string, tags: string[], runs: RunResult[]): CaseSummary {
    const passes = runs.filter(r => r.pass).length;
    const withTranscript = runs.filter(r => r.transcript);
    const mean = (pick: (r: RunResult) => number) =>
        withTranscript.length === 0 ? 0 : withTranscript.reduce((sum, r) => sum + pick(r), 0) / withTranscript.length;

    return {
        caseId,
        name,
        tags,
        attempts: runs.length,
        passes,
        passRate: runs.length === 0 ? 0 : passes / runs.length,
        meanLoops: mean(r => r.transcript!.loops),
        meanToolCalls: mean(r => r.transcript!.toolCalls.length),
        meanDurationMs: mean(r => r.transcript!.durationMs),
        meanTokens: mean(r => r.transcript!.tokens),
        runs,
    };
}

export function renderReport(report: EvalReport): string {
    const lines: string[] = [];
    lines.push('');
    lines.push(c(BOLD, `Harry evals — ${report.model} @ ${report.gitSha}`));
    lines.push(c(DIM, `${report.totals.cases} cases x ${report.repeats} attempt(s) in ${fmtDuration(report.totals.durationMs)}`));
    lines.push('');

    const rows = report.cases.map(cs => [
        cs.caseId,
        `${cs.passes}/${cs.attempts}`,
        pct(cs.passRate),
        cs.meanLoops.toFixed(1),
        cs.meanToolCalls.toFixed(1),
        fmtDuration(cs.meanDurationMs),
        Math.round(cs.meanTokens).toString(),
    ]);
    lines.push(table(['case', 'pass', 'rate', 'loops', 'tools', 'time', 'tokens'], rows,
        report.cases.map(cs => rateColour(cs.passRate))));

    // Failure detail: without this you know the number moved but not why.
    const failures = report.cases.flatMap(cs => cs.runs.filter(r => !r.pass).map(r => ({ cs, r })));
    if (failures.length > 0) {
        lines.push('');
        lines.push(c(BOLD, 'Failures'));
        for (const { cs, r } of failures) {
            const reason = r.timedOut ? 'timed out' : r.error ?? r.transcript?.outcomeMessage ?? '';
            lines.push(`  ${c(RED, '✗')} ${cs.caseId} #${r.attempt} ${c(DIM, reason)}`);
            for (const chk of r.checks.filter(k => !k.pass)) {
                lines.push(`      ${c(RED, '·')} ${chk.name}${chk.detail ? c(DIM, ` — ${chk.detail}`) : ''}`);
            }
            lines.push(`      ${c(DIM, `log: ${r.logPath}`)}`);
        }
    }

    lines.push('');
    const t = report.totals;
    const headline = `${t.passes}/${t.attempts} attempts passed (${pct(t.passRate)})`;
    lines.push(c(BOLD, `Total: `) + c(rateColour(t.passRate), headline));
    lines.push('');
    return lines.join('\n');
}

/** Diff two reports by pass rate, so progress (or regression) is visible. */
export function renderComparison(baseline: EvalReport, current: EvalReport): string {
    const lines: string[] = [];
    lines.push('');
    lines.push(c(BOLD, 'Comparison vs baseline'));
    lines.push(c(DIM, `baseline: ${baseline.model} @ ${baseline.gitSha} (${baseline.startedAt})`));
    lines.push(c(DIM, `current:  ${current.model} @ ${current.gitSha} (${current.startedAt})`));
    lines.push('');

    const byId = new Map(baseline.cases.map(cs => [cs.caseId, cs]));
    const rows: string[][] = [];
    const colours: string[] = [];

    // Only cases in both runs can be compared; the overall figure is computed
    // over that overlap, so a filtered run doesn't look like a suite-wide move.
    let sharedCases = 0;
    let sharedBaselinePasses = 0;
    let sharedBaselineAttempts = 0;
    let sharedCurrentPasses = 0;
    let sharedCurrentAttempts = 0;

    for (const cur of current.cases) {
        const base = byId.get(cur.caseId);
        if (!base) {
            rows.push([cur.caseId, '—', pct(cur.passRate), c(YELLOW, 'new')]);
            colours.push('');
            continue;
        }
        const delta = cur.passRate - base.passRate;
        rows.push([cur.caseId, pct(base.passRate), pct(cur.passRate), fmtDelta(delta)]);
        colours.push(delta > 0.001 ? GREEN : delta < -0.001 ? RED : DIM);

        sharedCases++;
        sharedBaselinePasses += base.passes;
        sharedBaselineAttempts += base.attempts;
        sharedCurrentPasses += cur.passes;
        sharedCurrentAttempts += cur.attempts;
    }

    // A case in the baseline but not here was almost always filtered out of
    // this run rather than deleted, so say "not run" — "removed" reads as a
    // regression that hasn't happened.
    const absent = baseline.cases.filter(base => !current.cases.some(cs => cs.caseId === base.caseId));
    for (const base of absent) {
        rows.push([base.caseId, pct(base.passRate), '—', c(DIM, 'not run')]);
        colours.push('');
    }

    lines.push(table(['case', 'baseline', 'current', 'delta'], rows, colours));

    if (sharedCurrentAttempts === 0) {
        lines.push('');
        lines.push(c(YELLOW, 'No cases in common with the baseline — nothing to compare.'));
        lines.push('');
        return lines.join('\n');
    }

    const baseRate = sharedBaselinePasses / sharedBaselineAttempts;
    const curRate = sharedCurrentPasses / sharedCurrentAttempts;
    lines.push('');
    const scope = absent.length > 0
        ? c(DIM, `  (over the ${sharedCases} case(s) in both; ${absent.length} not run)`)
        : '';
    lines.push(c(BOLD, 'Overall: ') + `${pct(baseRate)} → ${pct(curRate)} ${fmtDelta(curRate - baseRate)}` + scope);
    lines.push('');
    return lines.join('\n');
}

function fmtDelta(delta: number): string {
    if (Math.abs(delta) < 0.001) return c(DIM, '  0');
    const sign = delta > 0 ? '+' : '';
    return c(delta > 0 ? GREEN : RED, `${sign}${(delta * 100).toFixed(0)}pp`);
}

function rateColour(rate: number): string {
    if (rate >= 0.999) return GREEN;
    if (rate <= 0.001) return RED;
    return YELLOW;
}

function pct(rate: number): string {
    return `${Math.round(rate * 100)}%`;
}

function fmtDuration(ms: number): string {
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

/** Minimal left-aligned column layout; rowColours[i] tints row i's first cell. */
function table(headers: string[], rows: string[][], rowColours: string[] = []): string {
    const widths = headers.map((h, i) => Math.max(visibleLength(h), ...rows.map(r => visibleLength(r[i] ?? ''))));
    const pad = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - visibleLength(s)));

    const out: string[] = [];
    out.push(c(DIM, headers.map((h, i) => pad(h, widths[i])).join('  ')));
    rows.forEach((row, ri) => {
        const cells = row.map((cell, i) => pad(cell ?? '', widths[i]));
        const colour = rowColours[ri];
        out.push((colour && useColour ? `${colour}${cells[0]}${RESET}` : cells[0]) + '  ' + cells.slice(1).join('  '));
    });
    return out.join('\n');
}

/** Column widths must ignore ANSI escapes or the table skews. */
function visibleLength(s: string): number {
    // eslint-disable-next-line no-control-regex
    return s.replace(/\x1b\[[0-9;]*m/g, '').length;
}

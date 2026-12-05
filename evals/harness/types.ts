// Shared types for the eval harness.
//
// An "eval" is one directory under evals/cases containing a job brief, an
// optional fixture tree, and an assertion module. Running it produces a
// RunResult; running the whole suite produces an EvalReport, which is the
// artefact you diff between models/prompt changes to see whether Harry got
// better or worse.

/** Case definition, parsed from <case>/eval.json. */
export interface EvalCase {
    /** Directory name — the stable identifier used in reports and diffs. */
    id: string;
    /** Absolute path to the case directory. */
    dir: string;
    name: string;
    description?: string;
    /** Free-form labels for filtering, e.g. 'edit', 'search', 'compaction'. */
    tags: string[];
    /** Wall-clock budget for the agent process. Exceeding it fails the run. */
    timeoutMs: number;
    /** Cap on LLM round-trips. Hitting it means the model looped. */
    maxLoops: number;
    /** Directory copied into the workspace, relative to the case dir. */
    fixture: string;
    /** Written to the workspace's .h/config.json so runs are pinned. */
    config?: Record<string, string | number>;
}

/** One tool invocation observed during a run. */
export interface ToolCallRecord {
    name: string;
    ok: boolean;
    ms: number;
    /** Truncated argument JSON, for eyeballing loops in the log. */
    args?: string;
    error?: string;
}

/** What the agent actually did — emitted by the child process as JSON. */
export interface RunTranscript {
    /** True when makeCallToLLM returned without throwing. */
    ok: boolean;
    /**
     * Set when the run was cut short and this is what it had done so far.
     * A timeout is exactly when you most want to see the tool calls.
     */
    partial?: boolean;
    error?: string;
    /** Content of the last assistant message, used for sentinel classification. */
    finalText: string;
    outcome: 'job_complete' | 'job_blocked';
    outcomeMessage: string;
    /** LLM round-trips consumed. */
    loops: number;
    toolCalls: ToolCallRecord[];
    durationMs: number;
    /** Completion tokens generated across the run. */
    tokens: number;
    /** Final prompt context size in tokens, as reported by llama.cpp. */
    contextSize: number;
    model: string;
    /** Total messages in the session at the end of the run. */
    messages: number;
}

export interface CheckResult {
    name: string;
    pass: boolean;
    detail?: string;
}

/** One attempt at one case. */
export interface RunResult {
    caseId: string;
    /** 1-based; a case is run `repeat` times because small models are stochastic. */
    attempt: number;
    workspace: string;
    transcript?: RunTranscript;
    checks: CheckResult[];
    /** True only when every check passed. */
    pass: boolean;
    timedOut: boolean;
    error?: string;
    logPath: string;
}

/** Aggregated results for one case across all its attempts. */
export interface CaseSummary {
    caseId: string;
    name: string;
    tags: string[];
    attempts: number;
    passes: number;
    /** The headline metric: passes / attempts. */
    passRate: number;
    meanLoops: number;
    meanToolCalls: number;
    meanDurationMs: number;
    meanTokens: number;
    runs: RunResult[];
}

export interface EvalReport {
    startedAt: string;
    finishedAt: string;
    /** Model under test, as configured when the suite ran. */
    model: string;
    /** Harness commit, so a report can be tied back to the code that produced it. */
    gitSha: string;
    repeats: number;
    cases: CaseSummary[];
    totals: {
        cases: number;
        attempts: number;
        passes: number;
        passRate: number;
        durationMs: number;
    };
}

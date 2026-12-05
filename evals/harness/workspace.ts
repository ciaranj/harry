// Workspace preparation.
//
// Every attempt gets a fresh copy of the case's fixture. Harry's tools resolve
// paths against process.cwd() and its guardrails bound writes to it, so the
// workspace *is* the sandbox — nothing an eval does should ever touch the
// harness repo.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EvalCase } from './types.js';

/**
 * Build a clean workspace for one attempt and return its path.
 *
 * The fixture is committed to a throwaway git repo so `get_git_diff` works and
 * assertions can ask what the agent actually changed.
 */
export function prepareWorkspace(evalCase: EvalCase, root: string, attempt: number): string {
    const workspace = join(root, evalCase.id, String(attempt));
    rmSync(workspace, { recursive: true, force: true });
    mkdirSync(workspace, { recursive: true });

    const fixtureDir = join(evalCase.dir, evalCase.fixture);
    if (existsSync(fixtureDir)) {
        cpSync(fixtureDir, workspace, { recursive: true });
    }

    // The job brief lives alongside the fixture so the agent can read it back.
    cpSync(join(evalCase.dir, 'job.md'), join(workspace, 'job.md'));

    // Pin model/URL per run so a report says exactly what was under test, and
    // so a stray global config change can't silently alter results.
    if (evalCase.config && Object.keys(evalCase.config).length > 0) {
        mkdirSync(join(workspace, '.h'), { recursive: true });
        writeFileSync(
            join(workspace, '.h', 'config.json'),
            JSON.stringify({ ...evalCase.config, version: 1, updatedAt: new Date().toISOString() }, null, 2)
        );
    }

    initGitRepo(workspace);
    return workspace;
}

function initGitRepo(workspace: string): void {
    const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: workspace, stdio: 'ignore' });
    try {
        git('init', '-q');
        // Local identity so the commit works regardless of global git config.
        git('config', 'user.email', 'evals@harry.local');
        git('config', 'user.name', 'Harry Evals');
        git('config', 'commit.gpgsign', 'false');
        writeFileSync(join(workspace, '.gitignore'), '.h/\njob.md\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'fixture');
    } catch {
        // git is a nice-to-have here; assertions that need it will report the
        // failure themselves rather than sinking the whole run.
    }
}

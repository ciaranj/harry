import { describe, it, expect, afterEach } from 'vitest';
import { dispatchTool } from './llm.js';
import { createDefaultConfigStore } from './config/index.js';
import { GuardrailConfigManager } from './config/index.js';
import fs from 'node:fs';
import path from 'node:path';

// ===================================================================
// Guardrail enforcement — dispatchTool
// ===================================================================

type PermResult = 'allow' | 'deny' | 'neutral';

function stubGuardrails(access: PermResult | ((target: string) => PermResult)): GuardrailConfigManager {
    const checkPermission = typeof access === 'function' ? access : () => access;
    return { checkPermission } as unknown as GuardrailConfigManager;
}

describe('dispatchTool — guardrail enforcement', () => {
    const testFile = path.join(process.cwd(), '.guardrail-test-write.txt');

    afterEach(() => {
        if (fs.existsSync(testFile)) fs.unlinkSync(testFile);
    });

    it('denies a write when guardrails deny the target path', async () => {
        const result = await dispatchTool('write_to_file', { path: testFile, content: 'nope' }, { guardrails: stubGuardrails('deny') });
        expect(result).toMatch(/Permission denied/);
        expect(fs.existsSync(testFile)).toBe(false);
    });

    it('denies the whole call when any read_files path is denied', async () => {
        const guardrails = stubGuardrails((t) => (t.includes('package.json') ? 'deny' : 'allow'));
        const result = await dispatchTool('read_files', { paths: [{ path: 'README.md' }, { path: 'package.json' }] }, { guardrails });
        expect(result).toMatch(/Permission denied/);
    });

    it('allows the write when guardrails allow the target path', async () => {
        const result = await dispatchTool('write_to_file', { path: testFile, content: 'ok' }, { guardrails: stubGuardrails('allow') });
        expect(result).toMatch(/Successfully wrote/);
        expect(fs.existsSync(testFile)).toBe(true);
    });

    it('executes when guardrails are neutral (no rule)', async () => {
        const result = await dispatchTool('write_to_file', { path: testFile, content: 'ok' }, { guardrails: stubGuardrails('neutral') });
        expect(result).toMatch(/Successfully wrote/);
    });

    it('executes when no guardrails are provided (unchanged behaviour)', async () => {
        const result = await dispatchTool('write_to_file', { path: testFile, content: 'ok' });
        expect(result).toMatch(/Successfully wrote/);
    });

    it('does not deny tools that declare no permission targets', async () => {
        // get_git_diff takes no path args — it should run even under a blanket deny.
        // Assert on the structured result: the diff content may itself contain
        // arbitrary repo text, so don't match against the raw string.
        const result = await dispatchTool('get_git_diff', {}, { guardrails: stubGuardrails('deny') });
        expect(JSON.parse(result).success).toBe(true);
    });
});


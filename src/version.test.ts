import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERSION } from './version.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));

describe('VERSION', () => {
    it('matches the version in package.json', () => {
        expect(VERSION).toBe(pkg.version);
    });

    it('is a semver-shaped string', () => {
        expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
    });

    it('is generated from package.json by scripts/gen-version.mjs', () => {
        const script = fileURLToPath(new URL('../scripts/gen-version.mjs', import.meta.url));
        execFileSync('node', [script]);
        const generated = readFileSync(new URL('./version.ts', import.meta.url), 'utf-8');
        expect(generated).toContain(`export const VERSION = ${JSON.stringify(pkg.version)};`);
    });
});
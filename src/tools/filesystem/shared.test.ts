import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCanonicalPath } from './shared.js';

const tmpDirs: string[] = [];

function makeTmp(): string {
    // realpath the tmpdir itself: on macOS mkdtempSync returns /var/... which
    // is a symlink to /private/var, and we want stable real paths here.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harry-shared-')));
    tmpDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('resolveCanonicalPath', () => {
    it('accepts existing files when the base directory is reached via a symlink', () => {
        const real = makeTmp();
        const file = join(real, 'a.txt');
        writeFileSync(file, 'x');
        const link = join(real, 'link');
        symlinkSync(real, link);

        const { withinBounds } = resolveCanonicalPath(join(link, 'a.txt'), link);
        expect(withinBounds).toBe(true);
    });

    it('resolves the base directory itself through symlinks', () => {
        const real = makeTmp();
        const file = join(real, 'a.txt');
        writeFileSync(file, 'x');
        const link = join(real, 'link');
        symlinkSync(real, link);

        const { withinBounds } = resolveCanonicalPath(file, link);
        expect(withinBounds).toBe(true);
    });

    it('accepts a new (not-yet-existing) file whose parent is a symlink pointing into the base', () => {
        const real = makeTmp();
        mkdirSync(join(real, 'sub'));
        // A link OUTSIDE the base that resolves to a directory inside it.
        const outside = makeTmp();
        const link = join(outside, 'link');
        symlinkSync(join(real, 'sub'), link);

        const { withinBounds } = resolveCanonicalPath(join(link, 'new.txt'), real);
        expect(withinBounds).toBe(true);
    });

    it('still rejects paths outside the base directory', () => {
        const a = makeTmp();
        const b = makeTmp();
        const { withinBounds } = resolveCanonicalPath(join(b, 'x.txt'), a);
        expect(withinBounds).toBe(false);
    });
});
/**
 * Shared default patterns for ignoring directories across filesystem tools.
 */
export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  '.h',
  'node_modules',
  '.git',
  'build',
  'dist',
  '__pycache__',
  'venv',
  '.next',
] as const;

/**
 * Returns true if a directory name matches any of the given patterns.
 */
export function shouldExclude(dirName: string, patterns: readonly string[]): boolean {
  return patterns.includes(dirName);
}

// ---------------------------------------------------------------------------
// Path canonicalization & guardrails
// ---------------------------------------------------------------------------

import * as fs from 'node:fs';
import path from 'node:path';

/**
 * Resolve a path to its canonical absolute form, then verify it lives
 * underneath `baseDir` (defaults to process.cwd()).
 *
 * Steps:
 *   1. `path.resolve()` — make absolute (resolves `..`, `.`).
 *   2. `fs.realpathSync()` — resolve symlinks on disk. For files that do not
 *      exist yet, realpath the parent directory instead so paths that reach
 *      an in-bounds directory via a symlink are still recognised.
 *   3. Compare against the realpath'd baseDir — comparing a canonicalized
 *      path against an unresolved base would wrongly reject everything under
 *      a symlinked cwd (e.g. macOS /tmp).
 *
 * Returns `{ canonical, withinBounds }` so callers can decide whether to
 * allow the file or reject it.
 */
export function resolveCanonicalPath(
  filePath: string,
  baseDir: string = process.cwd()
): { canonical: string; withinBounds: boolean } {
  const resolved = path.resolve(filePath);

  let canonical: string;
  try {
    canonical = fs.realpathSync(resolved);
  } catch {
    // File may not exist yet (e.g. a new file being written).
    // Realpath the parent so the symlinked-directory case still resolves;
    // fall back to the resolved path if even the parent is unreachable.
    try {
      canonical = path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
    } catch {
      canonical = resolved;
    }
  }

  let realBaseDir = baseDir;
  try {
    realBaseDir = fs.realpathSync(baseDir);
  } catch {
    // Unreadable base — keep the unresolved form; the comparison below is
    // then only exact, which fails closed for symlinked layouts.
  }

  const sep = path.sep;
  const withinBounds =
    canonical === realBaseDir ||
    canonical.startsWith(realBaseDir + sep);

  return { canonical, withinBounds };
}

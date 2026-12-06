import { AppConfig } from '../../core/config/index.js';

const appConfig = AppConfig.getInstance();

// ---------------------------------------------------------------------------
// Bounded retry for web tools (fetch_url / search_web)
//
// The LLM client has its own retry/backoff in src/core/llm.ts; this is the
// tool-level equivalent for transient web failures. Timeouts are deliberately
// NOT retryable: a 60s timeout tripled is a 3-minute worst case, and both web
// tools already surface timeouts as a final failure.
// ---------------------------------------------------------------------------

export interface WebRetryConfig {
  maxRetries: number;
  baseDelayMs: number;
}

export function getWebRetryConfig(): WebRetryConfig {
  return {
    maxRetries: appConfig.getInt('WEB_TOOL_MAX_RETRIES', 2),
    baseDelayMs: appConfig.getInt('WEB_TOOL_RETRY_BASE_MS', 500),
  };
}

export type WebSleepFn = (ms: number) => Promise<void>;

/** Sleep that resolves early if the signal aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Exponential backoff for a 0-indexed attempt. */
export function computeBackoffMs(attempt: number, baseDelayMs: number): number {
  return baseDelayMs * Math.pow(2, attempt);
}

/**
 * True for transient network-level failures worth retrying. Abort errors and
 * timeouts are excluded: an abort means the caller is gone, and retrying a
 * timeout multiplies an already-bad worst-case latency.
 */
export function isTransientWebError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|network/i.test(msg);
}

export interface WithWebRetryOpts<T> {
  /** Retries after the initial attempt (2 = up to 3 attempts). */
  maxRetries: number;
  baseDelayMs: number;
  signal?: AbortSignal;
  /** Injectable sleep for tests; defaults to abortable exponential backoff. */
  sleepFn?: WebSleepFn;
  /** `result` is undefined when the attempt threw `err`. */
  shouldRetry: (result: T | undefined, err: unknown) => boolean;
}

/**
 * Run `fn`, retrying while `shouldRetry` approves and the signal stays live.
 * Always attempts at least once. Throws the last error if the final attempt
 * threw; otherwise returns the last result.
 */
export async function withWebRetry<T>(fn: (attempt: number) => Promise<T>, opts: WithWebRetryOpts<T>): Promise<T> {
  const sleepFn = opts.sleepFn ?? ((ms: number) => abortableSleep(ms, opts.signal));
  let lastResult: T | undefined;
  let lastErr: unknown;
  let attempt = 0;
  for (;;) {
    try {
      lastResult = await fn(attempt);
      lastErr = undefined;
    } catch (err) {
      lastResult = undefined;
      lastErr = err;
    }
    if (opts.signal?.aborted) break;
    if (attempt >= opts.maxRetries) break;
    if (!opts.shouldRetry(lastResult, lastErr)) break;
    await sleepFn(computeBackoffMs(attempt, opts.baseDelayMs));
    attempt++;
  }
  if (lastErr !== undefined) throw lastErr;
  return lastResult as T;
}
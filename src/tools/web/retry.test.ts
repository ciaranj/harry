import { describe, it, expect, vi } from 'vitest';
import {
  computeBackoffMs,
  isTransientWebError,
  abortableSleep,
  withWebRetry,
} from './retry.js';

describe('computeBackoffMs', () => {
  it('doubles the base delay per attempt (0-indexed)', () => {
    expect(computeBackoffMs(0, 500)).toBe(500);
    expect(computeBackoffMs(1, 500)).toBe(1000);
    expect(computeBackoffMs(2, 500)).toBe(2000);
  });
});

describe('isTransientWebError', () => {
  it('treats fetch/network failures as transient', () => {
    expect(isTransientWebError(new TypeError('fetch failed'))).toBe(true);
    expect(isTransientWebError(new Error('connect ECONNREFUSED 127.0.0.1:8888'))).toBe(true);
    expect(isTransientWebError(new Error('getaddrinfo ENOTFOUND searxng'))).toBe(true);
    expect(isTransientWebError(new Error('read ECONNRESET'))).toBe(true);
  });

  it('does not treat aborts as transient', () => {
    const err = new Error('This operation was aborted');
    err.name = 'AbortError';
    expect(isTransientWebError(err)).toBe(false);
  });

  it('does not treat timeouts as transient (retrying a 60s timeout triples worst-case latency)', () => {
    expect(isTransientWebError(new Error('fetch_url timeout after 60000ms'))).toBe(false);
  });

  it('does not treat unrelated errors as transient', () => {
    expect(isTransientWebError(new Error('invalid JSON'))).toBe(false);
    expect(isTransientWebError('some string')).toBe(false);
  });
});

describe('abortableSleep', () => {
  it('resolves after the delay', async () => {
    const start = Date.now();
    await abortableSleep(30);
    expect(Date.now() - start).toBeGreaterThanOrEqual(25);
  });

  it('resolves immediately when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const start = Date.now();
    await abortableSleep(10_000, ac.signal);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('resolves early when the signal aborts during the sleep', async () => {
    const ac = new AbortController();
    const p = abortableSleep(10_000, ac.signal);
    setTimeout(() => ac.abort(), 20);
    const start = Date.now();
    await p;
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('withWebRetry', () => {
  it('returns the first successful result without retrying', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    const result = await withWebRetry(fn, {
      maxRetries: 2,
      baseDelayMs: 1,
      sleepFn: async () => {},
      shouldRetry: (r) => r === 'fail',
    });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries while shouldRetry approves and returns the eventual success', async () => {
    const fn = vi.fn()
      .mockResolvedValueOnce('fail')
      .mockResolvedValueOnce('fail')
      .mockResolvedValueOnce('ok');
    const sleepFn = vi.fn().mockResolvedValue(undefined);
    const result = await withWebRetry(fn, {
      maxRetries: 2,
      baseDelayMs: 10,
      sleepFn,
      shouldRetry: (r) => r === 'fail',
    });
    expect(result).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
    // Exponential backoff: base * 2^attempt
    expect(sleepFn.mock.calls.map(c => c[0])).toEqual([10, 20]);
  });

  it('gives up after maxRetries and returns the last result', async () => {
    const fn = vi.fn().mockResolvedValue('fail');
    const result = await withWebRetry(fn, {
      maxRetries: 2,
      baseDelayMs: 1,
      sleepFn: async () => {},
      shouldRetry: () => true,
    });
    expect(result).toBe('fail');
    // 1 initial attempt + 2 retries
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('throws the last error when the final attempt threw', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('fetch failed'));
    await expect(
      withWebRetry(fn, {
        maxRetries: 1,
        baseDelayMs: 1,
        sleepFn: async () => {},
        shouldRetry: (_, err) => err !== undefined,
      })
    ).rejects.toThrow('fetch failed');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not retry when shouldRetry returns false', async () => {
    const fn = vi.fn().mockResolvedValue('fail');
    await withWebRetry(fn, {
      maxRetries: 3,
      baseDelayMs: 1,
      sleepFn: async () => {},
      shouldRetry: () => false,
    });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('stops retrying once the signal is aborted', async () => {
    const ac = new AbortController();
    const fn = vi.fn().mockImplementation(async () => {
      ac.abort();
      return 'fail';
    });
    const result = await withWebRetry(fn, {
      maxRetries: 3,
      baseDelayMs: 1,
      sleepFn: async () => {},
      signal: ac.signal,
      shouldRetry: () => true,
    });
    expect(result).toBe('fail');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
import { describe, it, expect, vi, afterEach } from 'vitest';
import { searchWeb } from './searchWeb.js';

// Some tests spy on global.fetch. Without restoring between tests the spies
// stack on global.fetch, so a later test's fresh spy sees inflated call counts.
afterEach(() => {
    vi.restoreAllMocks();
});

describe('searchWeb', () => {
    it('should return results when SEARXNG is configured', async () => {
        const searxngUrl = process.env.SEARXNG_URL;
        if (!searxngUrl) {
            expect(true).toBe(true);
            return;
        }

        const result = await searchWeb.execute({ query: 'test query' });

        expect(result.success).toBe(true);
        if (result.results.length > 0) {
            expect(result.results[0]).toHaveProperty('title');
            expect(result.results[0]).toHaveProperty('url');
            expect(result.results[0]).toHaveProperty('content');
        }
    }, 15000);

    it('should return success=true even with no results', async () => {
        const searxngUrl = process.env.SEARXNG_URL;
        if (!searxngUrl) {
            expect(true).toBe(true);
            return;
        }

        const result = await searchWeb.execute({ query: 'xyznonexistentquery12345abc' });

        expect(result.success).toBe(true);
    }, 15000);

    it('should handle special characters in query', async () => {
        const searxngUrl = process.env.SEARXNG_URL;
        if (!searxngUrl) {
            expect(true).toBe(true);
            return;
        }

        const result = await searchWeb.execute({ query: 'test & search "quotes"' });

        expect(result.success).toBe(true);
    }, 15000);

    // --- renderCallText tests ---

    it('renderCallText should show "Searching web for" with the query', () => {
        const text = searchWeb.renderCallText({ query: 'how to use vitest' });
        expect(text).toBe('Searching web for "how to use vitest"');
    });

    it('renderCallText should handle empty query', () => {
        const text = searchWeb.renderCallText({ query: '' });
        expect(text).toBe('Searching web for ""');
    });

    it('renderCallText should include special characters in the query', () => {
        const text = searchWeb.renderCallText({ query: 'test & "quotes"' });
        expect(text).toBe('Searching web for "test & "quotes""');
    });

    // --- retry tests (mocked fetch — no real network) ---

    it('should retry on 5xx responses and succeed', async () => {
        const fetchSpy = vi.spyOn(global, 'fetch')
            .mockResolvedValueOnce({ ok: false, status: 503 } as Response)
            .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ results: [{ title: 't', url: 'https://u.test/1', content: 'c' }] }),
            } as any);

        const result = await searchWeb.execute({ query: 'retry test' });

        expect(result.success).toBe(true);
        expect(result.results).toHaveLength(1);
        expect(fetchSpy).toHaveBeenCalledTimes(2);
    }, 20000);

    it('should give up after bounded retries on persistent 5xx', async () => {
        const fetchSpy = vi.spyOn(global, 'fetch')
            .mockResolvedValue({ ok: false, status: 503 } as Response);

        const result = await searchWeb.execute({ query: 'always failing' });

        expect(result.success).toBe(false);
        // 1 initial attempt + configured retries (default 2)
        expect(fetchSpy).toHaveBeenCalledTimes(3);
    }, 20000);

    // --- timeout test ---

    it('should timeout when SEARXNG is slow to respond', async () => {
        vi.useFakeTimers();
        const fetchSpy = vi.spyOn(global, 'fetch');

        // Mock fetch to resolve after 120s (longer than the 60s default timeout)
        fetchSpy.mockImplementation(
            () => new Promise((resolve) =>
                setTimeout(() => resolve({ ok: true, json: () => Promise.resolve({ results: [] }) }), 120000)
            )
        );

        const result = searchWeb.execute({ query: 'timeout test' });
        // Advance time past the 60s timeout
        vi.advanceTimersByTime(61000);

        const resolved = await result;

        expect(resolved.success).toBe(false);
        expect(resolved.results).toEqual([]);
        fetchSpy.mockRestore();
        vi.useRealTimers();
    }, 5000);
});

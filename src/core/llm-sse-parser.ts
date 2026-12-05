import { StringDecoder } from 'node:string_decoder';
import type { Logger } from 'pino';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parsed SSE event from the LLM streaming response. */
export interface SseEvent {
    timings?: { prompt_n?: number; cache_n?: number };
    choices?: Array<{
        delta?: {
            content?: string;
            reasoning_content?: string;
            tool_calls?: Array<{
                index: number;
                id?: string;
                type?: string;
                function?: { name?: string; arguments?: string };
            }>;
        };
        finish_reason?: string;
    }>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** 1 MB hard cap on accumulated partial JSON to prevent memory exhaustion. */
export const MAX_PARTIAL_JSON_BYTES = 1024 * 1024;

/** 30 seconds — timeout for accumulating partial JSON fragments. */
export const PARTIAL_JSON_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Idle watchdog
// ---------------------------------------------------------------------------

/**
 * Wraps an async iterator with an inactivity watchdog: if `idleTimeoutMs`
 * elapses without the source producing a value, iteration aborts with an
 * error and the underlying iterator is released.
 *
 * This is the difference between a hung agent and a recoverable failure. A
 * stalled HTTP body (server accepts the connection, then stops sending)
 * blocks `for await` forever, and the fetch-level timeout only covers
 * response headers — it is cleared the moment the response resolves.
 *
 * The error message contains "timeout" so the retry classifier in llm.ts
 * treats a stall like a transport timeout: retryable, then fatal.
 *
 * `idleTimeoutMs <= 0` disables the watchdog (pass-through).
 */
export async function* raceIdleTimeout<T>(
    iterator: AsyncIterator<T>,
    idleTimeoutMs: number
): AsyncGenerator<T, void, undefined> {
    try {
        while (true) {
            if (idleTimeoutMs <= 0) {
                const plain = await iterator.next();
                if (plain.done) return;
                yield plain.value;
                continue;
            }

            let timer: ReturnType<typeof setTimeout> | undefined;
            const watchdog = new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error(`LLM stream idle timeout: no SSE data for ${idleTimeoutMs}ms`)),
                    idleTimeoutMs
                );
            });
            let result: IteratorResult<T>;
            try {
                result = await Promise.race([iterator.next(), watchdog]);
            } finally {
                clearTimeout(timer);
            }
            if (result.done) return;
            yield result.value;
        }
    } finally {
        // Best-effort release so a stalled response body doesn't pin the
        // socket open after we've given up on it. Fire-and-forget on purpose:
        // for an async generator, return() is queued behind the still-pending
        // next() call, so awaiting it here would just recreate the hang.
        try {
            iterator.return?.()?.catch(() => {});
        } catch {
            // The source may already be errored or closed — nothing to clean up.
        }
    }
}

// ---------------------------------------------------------------------------
// SSE stream parser
// ---------------------------------------------------------------------------

/**
 * Parses a SSE stream and yields parsed events.
 *
 * Handles partial lines across chunks via a buffer, and accumulates
 * incomplete JSON fragments that span multiple network chunks.
 *
 * Supports:
 * - Standard SSE data lines: `data: {...}`
 * - Standalone JSON objects (no `data:` prefix)
 * - Cross-chunk JSON fragments (accumulates until valid JSON)
 * - `[DONE]` sentinel (stops iteration)
 * - Hard cap on partial JSON size (resets with rolling window)
 * - Partial JSON timeout (resets accumulation after 30s of silence)
 *
 * `idleTimeoutMs` arms the inactivity watchdog (see raceIdleTimeout); a
 * stream that stops delivering chunks throws instead of blocking forever.
 * 0 (the default) disables it — callers in the request path should always
 * pass a positive value.
 */
export async function* parseSseStream(
    body: ReadableStream,
    logger: Logger,
    idleTimeoutMs = 0
): AsyncIterable<SseEvent> {
    const decoder = new StringDecoder('utf8');
    let buffer = "";
    let partialJson = "";

    let partialJsonStart = Date.now();
    const chunks = raceIdleTimeout((body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator](), idleTimeoutMs);
    for await (const chunk of chunks) {
        const now = Date.now();
        if (partialJson && (now - partialJsonStart) > PARTIAL_JSON_TIMEOUT_MS) {
            partialJsonStart = now;
        }
        buffer += decoder.write(chunk);
        partialJsonStart = now;
        const lines = buffer.split('\n');
        buffer = lines.pop() || "";

        for (const line of lines) {
            if (!line.trim()) continue;
            const trimmed = line.trim();
            const data = trimmed.startsWith('data: ') ? trimmed.slice(6).trim() : trimmed.trim();
            if (data === '[DONE]') return;

            if (data.startsWith('{') || data.startsWith('[')) {
                partialJson += data;
                if (Buffer.byteLength(partialJson) > MAX_PARTIAL_JSON_BYTES) {
                    logger.warn(
                        { partialLength: Buffer.byteLength(partialJson) },
                        'SSE partial JSON exceeded hard cap, resetting'
                    );
                    const lastBytes = 4096;
                    partialJson = partialJson.slice(-lastBytes);
                    continue;
                }
                try {
                    yield JSON.parse(partialJson) as SseEvent;
                    partialJson = "";
                } catch {
                    const truncated = partialJson.length > 120 ? partialJson.slice(0, 120) + '…' : partialJson;
                    logger.warn(
                        { data: String(data), partial: truncated },
                        'SSE partial JSON (cross-chunk fragment)'
                    );
                }
            } else if (partialJson) {
                partialJson += data;
                try {
                    yield JSON.parse(partialJson) as SseEvent;
                    partialJson = "";
                } catch {
                    const truncated = partialJson.length > 120 ? partialJson.slice(0, 120) + '…' : partialJson;
                    logger.warn(
                        { data: String(data), partial: truncated },
                        'SSE partial JSON (cross-chunk fragment)'
                    );
                }
            }
        }
    }
}

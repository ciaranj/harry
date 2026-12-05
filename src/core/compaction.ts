import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Message, createMessage, Stats } from './types.js';
import { AppConfig } from './config/index.js';
import { SessionStore } from './session.js';
import { randomUUID } from 'node:crypto';


const appConfig = AppConfig.getInstance();

/**
 * Prefix of the model-visible notice marking the compressed history. Exported
 * so callers (and tests) can identify superseded notices without duplicating
 * the literal.
 */
export const COMPACTION_NOTICE_PREFIX = '[Compaction notice]';

export interface CompactionConfig {
    /** When context reaches this fraction of MAX_CONTEXT_SIZE (tokens), trigger compaction (default: 0.8) */
    threshold?: number;
    /** Number of recent assistant turns to keep uncompressed (default: 5) */
    recentTurns?: number;
    /** Tool outputs larger than this byte count are externalized to the session context directory (default: 2000) */
    maxToolOutputSize?: number;
    /** Max context size in tokens — overrides MAX_CONTEXT_SIZE from env for testing (default: from constants) */
    maxContextSize?: number;
    /**
     * Byte cap on the uncompressed recent tail (default: 32768). The recent
     * tail is kept at full fidelity, but its size is not: when the
     * count-based split leaves a tail larger than this, older assistant turns
     * move into the compressed region to bound prompt size. The last
     * assistant turn is never compacted. Set <= 0 to disable.
     */
    maxRecentTailBytes?: number;
    /**
     * Retention for externalized tool output files (default: 7 days). Older
     * `.txt` files in the session's compacted_tool_outputs directory are
     * collected at the start of each compaction. Set <= 0 to disable.
     */
    outputTtlDays?: number;
}

export interface CompactionResult {
    /** Path to the directory where externalized tool outputs were written. */
    contextMdPath?: string;
}

export type CompactionPhase = 'start' | 'compressing' | 'complete';

export type CompactionProgressCallback = (phase: CompactionPhase, pct?: number) => void;

function isCompactionNotice(msg: Message): boolean {
    return msg.role === 'system' && typeof msg.content === 'string' && msg.content.startsWith(COMPACTION_NOTICE_PREFIX);
}

/**
 * Deletes `.txt` files in `outputsDir` whose mtime is older than `ttlMs`.
 * Returns the number of files removed. Best-effort: a missing directory or
 * per-file errors are ignored. `ttlMs <= 0` disables collection.
 */
export function gcExternalizedOutputs(outputsDir: string, ttlMs: number, now: number = Date.now()): number {
    if (ttlMs <= 0) return 0;
    let entries: string[];
    try {
        entries = fs.readdirSync(outputsDir);
    } catch {
        return 0;
    }
    let removed = 0;
    for (const name of entries) {
        if (!name.endsWith('.txt')) continue;
        const filePath = path.join(outputsDir, name);
        try {
            const stat = fs.statSync(filePath);
            if (now - stat.mtimeMs > ttlMs) {
                fs.unlinkSync(filePath);
                removed++;
            }
        } catch {
            // Best-effort: skip files we cannot stat or remove.
        }
    }
    return removed;
}

export interface CompactionStrategy {
    onProgress?: CompactionProgressCallback;  // optional, for UI feedback
    shouldTrigger(store: SessionStore): boolean;
    doCompaction(store: SessionStore): Promise<CompactionResult>;
}

export class NoOpCompactionStrategy implements CompactionStrategy {
    onProgress?: CompactionProgressCallback;

    shouldTrigger(_store: SessionStore): boolean {
        return false;
    }

    async doCompaction(_store: SessionStore): Promise<CompactionResult> {
        return {};
    }
}

export class RunningMemoryStrategy implements CompactionStrategy {
    private config: Required<CompactionConfig>;
    onProgress?: CompactionProgressCallback;

    constructor(config?: CompactionConfig & { onProgress?: CompactionProgressCallback }) {
        this.config = {
            threshold: config?.threshold ?? appConfig.getFloat('AUTO_COMPACTION_THRESHOLD', 0.8),
            recentTurns: config?.recentTurns ?? 5,
            maxToolOutputSize: config?.maxToolOutputSize ?? 2000,
            maxContextSize: config?.maxContextSize ?? appConfig.getInt('MAX_CONTEXT_SIZE', 262144),
            maxRecentTailBytes: config?.maxRecentTailBytes ?? appConfig.getInt('MAX_RECENT_TAIL_BYTES', 32768),
            outputTtlDays: config?.outputTtlDays ?? appConfig.getInt('COMPACTED_OUTPUT_TTL_DAYS', 7),
        };
        this.onProgress = config?.onProgress;
    }

    shouldTrigger(store: SessionStore): boolean {
        const snapshot = store.getSnapshot();
        const thresholdBytes = this.config.threshold * this.config.maxContextSize;
        return (snapshot.stats?.contextSize ?? 0) > thresholdBytes;
    }

 

    async doCompaction(store: SessionStore): Promise<CompactionResult> {
        // No size heuristic here: the token-based decision lives in
        // shouldTrigger() (stats.contextSize vs threshold * maxContextSize).
        // A message-count gate here would silently block legitimate
        // compaction of tool-heavy histories; callers that want compaction
        // (manual /compact) always reach this method, and the UI reports a
        // no-op via the before/after byte summary when nothing was dropped.
        if (store.getMessages().length === 0) {
            return {};
        }

        // Emit the start event first so it's appended as the last message, then
        // re-read so we operate on a snapshot that includes it. This keeps the
        // start event from being clobbered by the updateMessages() call below,
        // and lets onProgress('complete') patch it in place afterwards.
        this.onProgress?.('start');
        const messages = store.getMessages();

        const outputsDir = store.compactedToolOutputsDirPath();
        if (!fs.existsSync(outputsDir)) {
            fs.mkdirSync(outputsDir, { recursive: true });
        }

        // Lazy retention: collect expired externalized outputs so the session
        // directory does not grow without bound across long sessions.
        gcExternalizedOutputs(outputsDir, this.config.outputTtlDays * 24 * 60 * 60 * 1000);

        // Keep recent turns uncompressed — find the Nth-to-last assistant message
        let recentStartIndex = messages.length;
        let assistantCount = 0;
        for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === 'assistant') {
                assistantCount++;
                if (assistantCount >= this.config.recentTurns) {
                    recentStartIndex = i;
                    break;
                }
            }
        }

        // Bound the uncompressed tail by bytes as well as turn count: a few
        // turns carrying large outputs can still blow the prompt budget.
        if (this.config.maxRecentTailBytes > 0 && recentStartIndex < messages.length) {
            const tailBytes = (from: number): number =>
                messages
                    .slice(from)
                    .reduce((sum, m) => sum + Buffer.byteLength(m.content ?? '') + Buffer.byteLength(m.reasoning_content ?? ''), 0);

            // The last assistant turn anchors the tail — never compact past it.
            let lastAssistantIndex = -1;
            for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i].role === 'assistant') {
                    lastAssistantIndex = i;
                    break;
                }
            }

            while (recentStartIndex < lastAssistantIndex && tailBytes(recentStartIndex) > this.config.maxRecentTailBytes) {
                // Move the boundary to the next assistant turn: everything from
                // the current boundary up to (not including) it joins the
                // compressed region. The last assistant always stays in the
                // tail — the loop invariant is recentStartIndex <=
                // lastAssistantIndex.
                let next = recentStartIndex + 1;
                while (next < messages.length && messages[next].role !== 'assistant') next++;
                if (next > lastAssistantIndex) break;
                recentStartIndex = next;
            }
        }

        const recentMessages = messages.slice(recentStartIndex);
        const olderMessages = messages.slice(0, recentStartIndex);

        // tool_call_id → tool name, so externalized-output placeholders can
        // tell the model what produced the content (and whether retrieval is
        // worth a tool call).
        const toolNameById = new Map<string, string>();
        for (const msg of messages) {
            for (const tc of msg.tool_calls ?? []) {
                toolNameById.set(tc.id, tc.function.name);
            }
        }

        // Compress older messages: drop reasoning, externalize large tool outputs
        const compressed: Message[] = [];
        // Earlier inline events (resets, prior compaction markers) that fall in
        // the compressed range are collapsed into a single marker (see below).
        let collapsedEvent = false;
        let externalizedCount = 0;
        let reasoningStripped = false;

        for (const msg of olderMessages) {
            if (msg.role === 'event') {
                collapsedEvent = true;
            } else if (isCompactionNotice(msg)) {
                // Stale notice from an earlier compaction: dropped here, and a
                // fresh notice for this compaction replaces it below.
            } else if (msg.role === 'system') {
                // Any other system message is preserved — the store does not
                // produce them, but silently discarding unknown roles is not
                // something compaction should do.
                compressed.push(msg);
            } else if (msg.role === 'user') {
                compressed.push(msg);
            } else if (msg.role === 'assistant') {
                if (msg.reasoning_content) {
                    reasoningStripped = true;
                }
                const cleanMsg: Message = {
                    id: msg.id,  // preserve original ID for deduplication
                    role: 'assistant',
                    content: msg.content ?? '',
                };
                // Preserve tool_calls: dropping them would orphan the tool
                // result messages that follow (they reference tool_call_id),
                // producing an invalid conversation that stalls the tool loop.
                if (msg.tool_calls && msg.tool_calls.length > 0) {
                    cleanMsg.tool_calls = msg.tool_calls;
                }
                // Keep the message if it has content OR carries tool_calls.
                // A pure tool-call turn has empty content but must survive so
                // its tool results stay paired.
                if (cleanMsg.content || cleanMsg.tool_calls) {
                    compressed.push(cleanMsg);
                }
            } else if (msg.role === 'tool') {
                const contentLength = msg.content?.length ?? 0;
                if (contentLength > this.config.maxToolOutputSize && !msg.content?.startsWith("[Externalized to session context → ")) {
                    const outputId = `${randomUUID()}`;
                    let finalPath = path.join(outputsDir, `${outputId}.txt`);

                    // Atomic write: try exclusive create first, then retry with unique suffixes.
                    // Each retry uses a new UUID to avoid TOCTOU races from stale existence checks.
                    for (let attempt = 0; attempt < 10; attempt++) {
                        try {
                            if (attempt > 0) {
                                const retryId = `${randomUUID()}`;
                                finalPath = path.join(outputsDir, `${retryId}.txt`);
                            }
                            await fsPromises.writeFile(finalPath, msg.content ?? '', { flag: 'wx', encoding: 'utf-8' });
                            break;
                        } catch (e: unknown) {
                            if ((e as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 9) {
                                continue; // retry with new UUID
                            }
                            throw e;
                        }
                    }

                    // Extract the UUID from the actual path for the retrieve message
                    const actualOutputId = path.basename(finalPath).replace('.txt', '');
                    externalizedCount++;
                    // Self-describing placeholder: keep the legacy prefix (the
                    // re-externalization guard above depends on it) but name
                    // the source tool and size so the model can judge whether
                    // retrieval is worth a tool call.
                    const toolName = msg.tool_call_id ? toolNameById.get(msg.tool_call_id) : undefined;
                    const sizeBytes = Buffer.byteLength(msg.content ?? '', 'utf-8');
                    const sourceLabel = toolName ? `${toolName} output, ${sizeBytes} bytes` : `${sizeBytes} bytes`;
                    compressed.push({
                        id: msg.id,  // preserve original ID for deduplication
                        role: 'tool',
                        content: `[Externalized to session context → ${sourceLabel} → use retrieve_tool_output("${actualOutputId}") to retrieve]`,
                        tool_call_id: msg.tool_call_id,
                    });
                } else {
                    compressed.push(msg);
                }
            }
        }

        // If any earlier events were swallowed by compaction, leave a single
        // marker at the compaction boundary so the timeline still reflects that
        // history was collapsed here.
        if (collapsedEvent) {
            compressed.push({
                id: randomUUID(),
                role: 'event',
                event: 'history_compacted',
                content: 'Earlier history compacted',
            });
        }

        // A prior notice sitting in the recent tail would be superseded by the
        // fresh one below (defensive: the boundary logic normally keeps
        // notices inside the compressed range, where they are dropped above).
        const staleNoticeInTail = recentMessages.some(isCompactionNotice);
        const keptRecent = recentMessages.filter(m => !isCompactionNotice(m));

        // Combine: compressed older + recent uncompressed (full fidelity)
        const newMessages = [...compressed, ...keptRecent];

        // Tell the model that history was compacted — otherwise it sees
        // references to messages that no longer exist and externalized
        // placeholders with no explanation. Only insert a notice when this
        // compaction actually changed something the model would notice.
        const changed =
            compressed.length !== olderMessages.length ||
            reasoningStripped ||
            externalizedCount > 0 ||
            staleNoticeInTail;
        if (changed) {
            const parts = [
                `${COMPACTION_NOTICE_PREFIX} ${olderMessages.length} earlier message(s) were compacted to stay within the context budget.`,
            ];
            if (reasoningStripped) {
                parts.push('Assistant reasoning in that history was removed.');
            }
            if (externalizedCount > 0) {
                parts.push(
                    `${externalizedCount} large tool output(s) were externalized and replaced with retrieve_tool_output("<id>") placeholders — call retrieve_tool_output with that id to read one back.`,
                );
            }
            newMessages.unshift(createMessage({ role: 'system', content: parts.join(' ') }));
        }

        // Mutate the store directly — the store notifies its subscribers
        store.updateMessages(() => newMessages);

        this.onProgress?.('complete', 100);

        return { contextMdPath: outputsDir };
    }
}

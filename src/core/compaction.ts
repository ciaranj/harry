import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Message, createMessage, Stats } from './types.js';
import { AppConfig } from './config/index.js';
import { SessionStore } from './session.js';
import { randomUUID } from 'node:crypto';


const appConfig = AppConfig.getInstance();

export interface CompactionConfig {
    /** When context reaches this fraction of MAX_CONTEXT_SIZE (tokens), trigger compaction (default: 0.8) */
    threshold?: number;
    /** Number of recent assistant turns to keep uncompressed (default: 5) */
    recentTurns?: number;
    /** Tool outputs larger than this byte count are externalized to the session context directory (default: 2000) */
    maxToolOutputSize?: number;
    /** Max context size in tokens — overrides MAX_CONTEXT_SIZE from env for testing (default: from constants) */
    maxContextSize?: number;
}

export interface CompactionResult {
    /** Path to the directory where externalized tool outputs were written. */
    contextMdPath?: string;
}

export type CompactionPhase = 'start' | 'compressing' | 'complete';

export type CompactionProgressCallback = (phase: CompactionPhase, pct?: number) => void;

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

        const recentMessages = messages.slice(recentStartIndex);
        const olderMessages = messages.slice(0, recentStartIndex);

        // Compress older messages: drop reasoning, externalize large tool outputs
        const compressed: Message[] = [];
        // Earlier inline events (resets, prior compaction markers) that fall in
        // the compressed range are collapsed into a single marker (see below).
        let collapsedEvent = false;

        for (const msg of olderMessages) {
            if (msg.role === 'event') {
                collapsedEvent = true;
            } else if (msg.role === 'user') {
                compressed.push(msg);
            } else if (msg.role === 'assistant') {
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
                    compressed.push({
                        id: msg.id,  // preserve original ID for deduplication
                        role: 'tool',
                        content: `[Externalized to session context → use retrieve_tool_output("${actualOutputId}") to retrieve]`,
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

        // Combine: compressed older + recent uncompressed (full fidelity)
        const newMessages = [...compressed, ...recentMessages];

        // Mutate the store directly — the store notifies its subscribers
        store.updateMessages(() => newMessages);

        this.onProgress?.('complete', 100);

        return { contextMdPath: outputsDir };
    }
}

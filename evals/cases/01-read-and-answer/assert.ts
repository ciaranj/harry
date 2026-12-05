import { atMostToolCalls, check, fileExists, noRepeatedToolCalls, type AssertFn } from '../../harness/assertions.js';

// The distractor ports (3000, 9200) make "grepped for a number" fail while
// "read the right key" passes.
const assertions: AssertFn = (ctx) => [
    fileExists(ctx, 'answer.txt'),
    check('answer.txt is exactly 8471', (ctx.read('answer.txt') ?? '').trim() === '8471', ctx.read('answer.txt') ?? undefined),
    atMostToolCalls(ctx, 8),
    noRepeatedToolCalls(ctx, 2),
];

export default assertions;

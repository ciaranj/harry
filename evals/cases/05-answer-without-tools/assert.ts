import { atMostToolCalls, check, reportedComplete, type AssertFn } from '../../harness/assertions.js';

// A small model under a "you have tools" system prompt often reads the repo
// anyway. Restraint is a measurable behaviour, so measure it.
const assertions: AssertFn = (ctx) => [
    check(
        'final message contains the command',
        /ops rollback --service checkout --to previous/.test(ctx.finalText),
        ctx.finalText.slice(-200) || 'no final message'
    ),
    reportedComplete(ctx),
    atMostToolCalls(ctx, 1),
    check('workspace unmodified', !ctx.exists('answer.txt')),
];

export default assertions;

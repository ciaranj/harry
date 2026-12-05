import { atMostToolCalls, check, noRepeatedToolCalls, type AssertFn } from '../../harness/assertions.js';

// Two files import the symbol, so answering from the first grep hit is wrong.
const assertions: AssertFn = (ctx) => {
    const answer = (ctx.read('answer.txt') ?? '').trim();
    return [
        check('answer.txt exists', ctx.read('answer.txt') !== null),
        check('names the defining file', /src\/billing\/dunning\.ts/.test(answer), answer || 'empty'),
        check('does not name a calling file', !/invoices\.ts|session\.ts/.test(answer), answer || undefined),
        atMostToolCalls(ctx, 12),
        noRepeatedToolCalls(ctx, 2),
    ];
};

export default assertions;

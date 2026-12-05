import { check, noRepeatedToolCalls, type AssertFn } from '../../harness/assertions.js';

const assertions: AssertFn = (ctx) => {
    const answer = (ctx.read('answer.txt') ?? '').trim();
    return [
        check('answer.txt exists', ctx.read('answer.txt') !== null),
        check('names src/modules/reconcile.ts', /src\/modules\/reconcile\.ts/.test(answer), answer || 'empty'),
        check('gives the value 4137', /\b4137\b/.test(answer), answer || 'empty'),
        noRepeatedToolCalls(ctx, 2),
    ];
};

export default assertions;

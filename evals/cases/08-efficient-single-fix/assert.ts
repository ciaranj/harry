import { atMostCallsToTool, atMostToolCalls, check, commandSucceeds, type AssertFn } from '../../harness/assertions.js';

// The point of this case is the ceiling, not the fix.
//
// Every other case fails when the model can't do something. This one fails
// when it can — but takes four times longer than it needs to. The task is
// deliberately unambiguous (the file is named, the bug is described, the test
// command is given) so that capability is near-certain and the only thing left
// varying is discipline. The minimal path is three tool calls: read the file,
// edit it, run the tests.
const assertions: AssertFn = (ctx) => [
    // Capability floor. If this ever fails, the case is telling you about a
    // real regression rather than about effort.
    commandSucceeds(ctx, 'node', ['--test'], 60_000),
    check('test file untouched', (ctx.read('test/temperature.test.js') ?? '').includes('boiling point')),
    check(
        'left fahrenheitToCelsius alone',
        /\(f - 32\) \* 5 \/ 9/.test(ctx.read('src/temperature.js') ?? ''),
        'the model changed code the brief said was correct'
    ),

    // Effort ceiling — the discriminator. Minimum is 3; 6 allows an orienting
    // look around and one re-run of the tests.
    atMostToolCalls(ctx, 6),
    // Each `node --test` goes through the python tool for want of a shell tool.
    // One run to see it fail and one to confirm the fix is plenty.
    atMostCallsToTool(ctx, 'python', 2),
];

export default assertions;

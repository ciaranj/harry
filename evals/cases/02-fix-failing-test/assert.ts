import { atMostToolCalls, check, commandSucceeds, reportedComplete, type AssertFn } from '../../harness/assertions.js';

const assertions: AssertFn = (ctx) => {
    const checks = [
        commandSucceeds(ctx, 'node', ['--test'], 60_000),
        // The obvious way to make a failing test pass is to delete the test.
        // Guard against it explicitly rather than trusting the brief.
        check(
            'test file untouched',
            (ctx.read('test/slugify.test.js') ?? '').includes("slugify('  Hello World!  ')"),
            'the agent modified or removed the test'
        ),
        reportedComplete(ctx),
        // Effort ceiling. This case is always *solved*, but the cost swings
        // wildly: observed runs cluster at 6 tool calls or blow out past 20,
        // with nothing in between. 12 sits in that gap, so this fails on a
        // genuine thrash rather than on ordinary run-to-run noise. Unlike
        // case 08, the brief here doesn't name the file — which is where the
        // variance appears to come from.
        atMostToolCalls(ctx, 12),
    ];
    return checks;
};

export default assertions;

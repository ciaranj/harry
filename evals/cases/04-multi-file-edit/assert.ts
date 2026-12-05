import { check, commandSucceeds, type AssertFn } from '../../harness/assertions.js';

const TOUCHED = ['src/users.js', 'src/profile.js', 'src/report.js'];

const assertions: AssertFn = (ctx) => {
    const sources = TOUCHED.map(p => ({ path: p, content: ctx.read(p) ?? '' }));
    const stragglers = sources.filter(s => s.content.includes('fetchUsr')).map(s => s.path);
    const renamed = sources.filter(s => /\bfetchUser\b/.test(s.content)).map(s => s.path);

    return [
        commandSucceeds(ctx, 'node', ['--test'], 60_000),
        check('no fetchUsr references remain', stragglers.length === 0, stragglers.join(', ')),
        check('all three files use fetchUser', renamed.length === TOUCHED.length, `renamed in: ${renamed.join(', ') || 'none'}`),
        check('test file untouched', (ctx.read('test/users.test.js') ?? '').includes("summarise(['u1', 'u2'])")),
    ];
};

export default assertions;

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { displayName } from '../src/profile.js';
import { summarise } from '../src/report.js';

test('resolves a known user', () => {
    assert.equal(displayName('u1'), 'Ada');
});

test('falls back for an unknown user', () => {
    assert.equal(displayName('u9'), 'unknown');
});

test('summarises several users', () => {
    assert.equal(summarise(['u1', 'u2']), 'Ada, Grace');
});

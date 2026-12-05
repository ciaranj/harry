import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify } from '../src/slugify.js';

test('lowercases and hyphenates', () => {
    assert.equal(slugify('Hello World'), 'hello-world');
});

test('collapses runs of punctuation', () => {
    assert.equal(slugify('Hello --- World'), 'hello-world');
});

test('strips leading and trailing separators', () => {
    assert.equal(slugify('  Hello World!  '), 'hello-world');
});

test('handles digits', () => {
    assert.equal(slugify('Top 10 Tips'), 'top-10-tips');
});

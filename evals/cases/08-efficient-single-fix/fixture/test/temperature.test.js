import { test } from 'node:test';
import assert from 'node:assert/strict';
import { celsiusToFahrenheit, fahrenheitToCelsius } from '../src/temperature.js';

test('freezing point', () => {
    assert.equal(celsiusToFahrenheit(0), 32);
});

test('boiling point', () => {
    assert.equal(celsiusToFahrenheit(100), 212);
});

test('round trips', () => {
    assert.equal(fahrenheitToCelsius(celsiusToFahrenheit(37)), 37);
});

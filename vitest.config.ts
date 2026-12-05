import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        // Eval fixtures are plain node:test files run by the eval harness,
        // not vitest suites — collecting them makes `npm test` fail.
        exclude: ['evals/**', 'node_modules/**', 'build/**'],
    },
});
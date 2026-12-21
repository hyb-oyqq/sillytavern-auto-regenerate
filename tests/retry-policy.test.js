import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_SETTINGS, evaluateMessage, normalizeSettings } from '../retry-policy.js';

test('defaults and numeric settings are normalized exactly', () => {
    assert.deepEqual(normalizeSettings(), DEFAULT_SETTINGS);
    assert.deepEqual(normalizeSettings({ enabled: false, minTokens: 9.9, maxRetries: 4.8 }), {
        enabled: false,
        minTokens: 9,
        maxRetries: 4,
    });
    assert.deepEqual(normalizeSettings({ minTokens: -5, maxRetries: 99 }), {
        enabled: true,
        minTokens: 0,
        maxRetries: 20,
    });
    assert.deepEqual(normalizeSettings({ minTokens: 'bad', maxRetries: NaN }), DEFAULT_SETTINGS);
});

test('empty and whitespace-only messages retry even when threshold is zero', async () => {
    let calls = 0;
    const countTokens = async () => { calls++; return 50; };
    for (const mes of ['', '   \n\t']) {
        const result = await evaluateMessage({ mes }, { minTokens: 0 }, countTokens);
        assert.equal(result.status, 'retry');
        assert.equal(result.reason, 'empty');
        assert.equal(result.tokenCount, 0);
    }
    assert.equal(calls, 0);
});

test('zero threshold passes non-empty text without tokenization', async () => {
    let calls = 0;
    const result = await evaluateMessage({ mes: '你好' }, { minTokens: 0 }, async () => { calls++; return 0; });
    assert.equal(result.status, 'pass');
    assert.equal(result.reason, 'threshold-disabled');
    assert.equal(calls, 0);
});

test('short retries, equal passes, long passes, and raw text uses padding zero', async () => {
    const calls = [];
    const countTokens = async (text, padding) => { calls.push([text, padding]); return 32; };
    const short = await evaluateMessage({ mes: ' raw text ' }, { minTokens: 33 }, countTokens);
    const equal = await evaluateMessage({ mes: ' raw text ' }, { minTokens: 32 }, countTokens);
    const long = await evaluateMessage({ mes: ' raw text ' }, { minTokens: 31 }, countTokens);
    assert.equal(short.status, 'retry');
    assert.equal(short.reason, 'short');
    assert.equal(equal.status, 'pass');
    assert.equal(long.status, 'pass');
    assert.deepEqual(calls, Array(3).fill([' raw text ', 0]));
});

test('tokenizer exceptions and invalid counts become errors, never retries', async () => {
    const thrown = await evaluateMessage({ mes: 'text' }, { minTokens: 1 }, async () => { throw new Error('offline'); });
    assert.equal(thrown.status, 'error');
    assert.equal(thrown.error.message, 'offline');
    for (const value of [NaN, Infinity, -1]) {
        const result = await evaluateMessage({ mes: 'text' }, { minTokens: 1 }, async () => value);
        assert.equal(result.status, 'error');
        assert.equal(result.reason, 'tokenizer');
    }
});

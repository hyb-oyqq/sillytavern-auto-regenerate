import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_SETTINGS, evaluateMessage, normalizeSettings } from '../retry-policy.js';

test('defaults and numeric settings are normalized exactly', () => {
    assert.deepEqual(normalizeSettings(), DEFAULT_SETTINGS);
    assert.deepEqual(normalizeSettings({ enabled: false, minTokens: 9.9, maxRetries: 4.8 }), {
        enabled: false,
        minTokens: 9,
        keywordMinTokens: 256,
        keywords: DEFAULT_SETTINGS.keywords,
        maxRetries: 4,
    });
    assert.deepEqual(normalizeSettings({ minTokens: -5, maxRetries: 99 }), {
        enabled: true,
        minTokens: 0,
        keywordMinTokens: 256,
        keywords: DEFAULT_SETTINGS.keywords,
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
    const result = await evaluateMessage({ mes: '你好' }, { minTokens: 0, keywords: [] }, async () => { calls++; return 0; });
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


test('keyword settings normalize lines, blanks, duplicates and invalid numbers', () => {
    const settings = normalizeSettings({
        keywordMinTokens: '128.9',
        keywords: [' 抱歉，我无法 ', '', '抱歉，我无法', 'I can\'t assist'],
    });
    assert.equal(settings.keywordMinTokens, 128);
    assert.deepEqual(settings.keywords, ['抱歉，我无法', 'I can\'t assist']);
    assert.equal(normalizeSettings({ keywordMinTokens: -1 }).keywordMinTokens, 0);
    assert.equal(normalizeSettings({ keywordMinTokens: 99999 }).keywordMinTokens, 10000);
});

test('keyword rule retries below its independent threshold and ignores case', async () => {
    let calls = 0;
    const settings = { minTokens: 0, keywordMinTokens: 256, keywords: ['抱歉，我无法', 'I can\'t assist'] };
    const countTokens = async () => { calls++; return 100; };
    const chinese = await evaluateMessage({ mes: '抱歉，我无法完成这个请求。' }, settings, countTokens);
    const english = await evaluateMessage({ mes: 'I CAN\'T ASSIST with that.' }, settings, countTokens);
    assert.equal(chinese.status, 'retry');
    assert.equal(chinese.reason, 'keyword');
    assert.equal(chinese.matchedKeyword, '抱歉，我无法');
    assert.equal(english.reason, 'keyword');
    assert.equal(english.tokenCount, 100);
    assert.equal(calls, 2);
});

test('keyword misses, equal thresholds and disabled keywords pass without retry', async () => {
    let calls = 0;
    const settings = { minTokens: 0, keywordMinTokens: 256, keywords: ['抱歉，我无法'] };
    const countTokens = async value => { calls++; return value; };
    assert.equal((await evaluateMessage({ mes: '普通剧情' }, settings, () => countTokens(100))).status, 'pass');
    assert.equal((await evaluateMessage({ mes: '抱歉，我无法' }, settings, () => countTokens(256))).status, 'pass');
    assert.equal((await evaluateMessage({ mes: '抱歉，我无法' }, { ...settings, keywordMinTokens: 0 }, countTokens)).status, 'pass');
    assert.equal(calls, 2);
});

test('short reply takes precedence when both rules match', async () => {
    const result = await evaluateMessage(
        { mes: '抱歉，我无法' },
        { minTokens: 32, keywordMinTokens: 256, keywords: ['抱歉，我无法'] },
        async () => 10,
    );
    assert.equal(result.reason, 'short');
});

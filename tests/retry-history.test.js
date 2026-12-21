import assert from 'node:assert/strict';
import test from 'node:test';
import { appendRetryHistory, getRetryHistory, setRetryHistory } from '../retry-history.js';

test('retry records preserve existing extra data and append attempts', () => {
    const message = { extra: { model: 'test-model' } };
    appendRetryHistory(message, { reason: 'empty', tokenCount: 0 }, 1);
    appendRetryHistory(message, { reason: 'keyword', tokenCount: 8, matchedKeyword: '抱歉' }, 2);
    assert.equal(message.extra.model, 'test-model');
    assert.equal(message.extra.autoRegenerate.retries, 2);
    assert.deepEqual(message.extra.autoRegenerate.history.map(x => x.reason), ['empty', 'keyword']);
    assert.equal(message.extra.autoRegenerate.history[1].matchedKeyword, '抱歉');
    assert.ok(message.extra.autoRegenerate.history.every(x => !Number.isNaN(Date.parse(x.at))));
});

test('history reads are defensive copies and malformed data is empty', () => {
    assert.deepEqual(getRetryHistory({}), []);
    const message = {};
    setRetryHistory(message, [{ attempt: 1, reason: 'short', tokenCount: 2 }]);
    const copy = getRetryHistory(message);
    copy.length = 0;
    assert.equal(message.extra.autoRegenerate.retries, 1);
});

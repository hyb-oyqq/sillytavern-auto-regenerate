import assert from 'node:assert/strict';
import test from 'node:test';
import { createRetryController } from '../retry-controller.js';

function fixture(overrides = {}) {
    const context = { chatId: 'chat-a', chat: [
        { is_user: true, mes: '问题' },
        { is_user: false, mes: '' },
    ] };
    const settings = { enabled: true, minTokens: 32, maxRetries: 3 };
    const calls = { generate: 0, tokens: 0, persist: 0, info: [], error: [], success: [], warning: [] };
    const replies = overrides.replies || [];
    const generations = [];
    const generate = overrides.generate || (async type => {
        calls.generate++;
        assert.equal(type, 'regenerate');
        controller.onGenerationStarted('regenerate');
        context.chat.at(-1).mes = replies.length ? replies.shift() : '';
        await controller.onGenerationEnded();
    });
    const controller = createRetryController({
        getContext: () => context,
        getSettings: () => settings,
        countTokens: overrides.countTokens || (async () => { calls.tokens++; return 1; }),
        generate: (...args) => {
            const promise = generate(...args);
            generations.push(Promise.resolve(promise));
            return promise;
        },
        notify: {
            info: text => calls.info.push(text), error: text => calls.error.push(text),
            success: text => calls.success.push(text), warning: text => calls.warning.push(text),
        },
        logger: { error() {} },
        persist: async () => { calls.persist++; },
    });
    async function settle() {
        for (let index = 0; index < generations.length; index++) await generations[index];
    }
    return { context, settings, calls, controller, settle };
}

async function finishNormal(f) {
    f.controller.onGenerationStarted('normal');
    await f.controller.onGenerationEnded();
    await f.settle();
}

test('three retries exclude the initial generation and cap the chain', async () => {
    const f = fixture();
    await finishNormal(f);
    assert.equal(f.calls.generate, 3);
    assert.equal(f.controller.getState().status, 'capped');
    assert.equal(f.controller.getState().retries, 3);
    assert.match(f.calls.warning.at(-1), /3/);
});

test('a passing retry ends the chain and reports actual token count', async () => {
    const f = fixture({ replies: ['足够长'], countTokens: async text => text === '足够长' ? 32 : 1 });
    await finishNormal(f);
    assert.equal(f.calls.generate, 1);
    assert.equal(f.controller.getState().status, 'passed');
    assert.equal(f.controller.getState().tokenCount, 32);
    assert.equal(f.calls.success.length, 1);
});

test('zero max retries and disabled settings never regenerate', async () => {
    const zero = fixture(); zero.settings.maxRetries = 0;
    await finishNormal(zero);
    assert.equal(zero.calls.generate, 0);
    assert.equal(zero.controller.getState().status, 'capped');
    const disabled = fixture(); disabled.settings.enabled = false;
    await finishNormal(disabled);
    assert.equal(disabled.calls.generate, 0);
});

test('stop and chat changes invalidate pending checks', async () => {
    for (const action of ['stop', 'chat']) {
        let release;
        const f = fixture({ countTokens: () => new Promise(resolve => { release = () => resolve(1); }) });
        f.context.chat[1].mes = '短回复';
        f.controller.onGenerationStarted('normal');
        const checking = f.controller.onGenerationEnded();
        if (action === 'stop') f.controller.cancel('stopped');
        else { f.context.chatId = 'chat-b'; f.context.chat = [{ is_user: false, mes: 'new' }]; }
        release(); await checking;
        assert.equal(f.calls.generate, 0);
    }
});

test('message edits during tokenization invalidate the old reply', async () => {
    let release;
    const f = fixture({ countTokens: () => new Promise(resolve => { release = () => resolve(1); }) });
    f.context.chat[1].mes = '短回复';
    f.controller.onGenerationStarted('normal');
    const checking = f.controller.onGenerationEnded();
    f.context.chat[1].mes = '主人已经编辑';
    f.controller.onMessageEdited(1);
    release(); await checking;
    assert.equal(f.calls.generate, 0);
});

test('dry runs, quiet generation and impersonation are ignored', async () => {
    for (const [type, dryRun] of [['normal', true], ['quiet', false], ['impersonate', false]]) {
        const f = fixture();
        f.controller.onGenerationStarted(type, {}, dryRun);
        await f.controller.onGenerationEnded();
        assert.equal(f.calls.generate, 0);
    }
});

test('duplicate completion events cannot start parallel retries', async () => {
    let release;
    const f = fixture({ countTokens: () => new Promise(resolve => { release = () => resolve(1); }) });
    f.context.chat[1].mes = '短回复';
    f.settings.maxRetries = 1;
    f.controller.onGenerationStarted('normal');
    const first = f.controller.onGenerationEnded();
    const second = f.controller.onGenerationEnded();
    release(); await Promise.all([first, second]);
    await f.settle();
    assert.equal(f.calls.generate, 1);
});

test('automatic retries retain rejected replies as older swipe branches', async () => {
    const f = fixture({
        countTokens: async text => text === '合格回复' ? 32 : 1,
        generate: async () => {
            f.calls.generate++;
            f.controller.onGenerationStarted('regenerate');
            f.context.chat[f.context.chat.length - 1] = {
                is_user: false,
                mes: '合格回复',
                swipes: ['合格回复'],
                swipe_id: 0,
                swipe_info: [{ send_date: 'new' }],
            };
            await f.controller.onGenerationEnded();
        },
    });
    const rejected = f.context.chat.at(-1);
    rejected.mes = '短回复';
    rejected.swipes = ['短回复'];
    rejected.swipe_id = 0;
    rejected.swipe_info = [{ send_date: 'old' }];
    await finishNormal(f);
    const current = f.context.chat.at(-1);
    assert.equal(current.mes, '合格回复');
    assert.deepEqual(current.swipes, ['短回复', '合格回复']);
    assert.deepEqual(current.swipe_info, [{ send_date: 'old' }, { send_date: 'new' }]);
    assert.equal(current.swipe_id, 1);
});

test('native regenerate deletion does not cancel the new regeneration session', async () => {
    const f = fixture({ replies: ['合格回复'], countTokens: async () => 32 });
    f.controller.onGenerationStarted('regenerate');
    f.controller.onMessageDeleted(1);
    await f.controller.onGenerationEnded();
    await f.settle();
    assert.equal(f.calls.generate, 1);
    assert.equal(f.controller.getState().status, 'passed');
});

test('deletion still cancels a non-regenerate pending check', async () => {
    let release;
    const f = fixture({ countTokens: () => new Promise(resolve => { release = () => resolve(1); }) });
    f.context.chat[1].mes = '短回复';
    f.controller.onGenerationStarted('normal');
    const checking = f.controller.onGenerationEnded();
    f.controller.onMessageDeleted(1);
    release(); await checking;
    assert.equal(f.calls.generate, 0);
    assert.equal(f.controller.getState().status, 'cancelled');
});

test('late rejection from a cancelled generation stays silent and cannot overwrite state', async () => {
    let rejectGeneration;
    const f = fixture({ generate: () => {
        f.calls.generate++;
        return new Promise((_, reject) => { rejectGeneration = reject; });
    } });
    f.controller.onGenerationStarted('normal');
    await f.controller.onGenerationEnded();
    f.controller.cancel('stopped');
    rejectGeneration(new Error('late failure'));
    await f.settle().catch(() => {});
    assert.equal(f.controller.getState().status, 'cancelled');
    assert.equal(f.calls.error.length, 0);
});

test('a synchronous generation failure clears pending state and reports error', async () => {
    const f = fixture({ generate: () => { f.calls.generate++; throw new Error('busy'); } });
    await finishNormal(f);
    assert.equal(f.controller.getState().status, 'error');
    assert.equal(f.calls.error.length, 1);
    await f.controller.onGenerationEnded();
    assert.equal(f.calls.generate, 1);
});

test('automatic retry waits until the previous native streaming processor is released', async () => {
    let nativeCleanupFinished = false;
    const f = fixture({
        replies: ['合格回复'],
        countTokens: async text => text === '合格回复' ? 32 : 1,
        generate: async () => {
            f.calls.generate++;
            assert.equal(nativeCleanupFinished, true, 'retry must not overlap native streaming cleanup');
            assert.equal(f.context.streamingProcessor, null);
            f.controller.onGenerationStarted('regenerate');
            f.context.chat.at(-1).mes = '合格回复';
            await f.controller.onGenerationEnded();
        },
    });
    f.context.streamingProcessor = { type: 'normal', isFinished: true };
    setTimeout(() => {
        f.context.streamingProcessor = null;
        nativeCleanupFinished = true;
    }, 20);
    await finishNormal(f);
    assert.equal(f.calls.generate, 1);
    assert.equal(f.controller.getState().status, 'passed');
});

test('another extension generation cancels a retry waiting for streaming release', async () => {
    const f = fixture({ generate: async () => { f.calls.generate++; } });
    f.context.streamingProcessor = { type: 'normal', isFinished: true };
    setTimeout(() => f.controller.onGenerationStarted('normal'), 5);
    setTimeout(() => { f.context.streamingProcessor = null; }, 20);
    await finishNormal(f);
    assert.equal(f.calls.generate, 0);
    assert.equal(f.controller.getState().status, 'generating');
});


test('keyword rejection retries once and explains the matched keyword', async () => {
    const f = fixture({
        replies: ['合格回复'],
        countTokens: async text => text === '合格回复' ? 300 : 100,
    });
    f.settings.keywordMinTokens = 256;
    f.settings.keywords = ['抱歉，我无法'];
    f.context.chat.at(-1).mes = '抱歉，我无法完成这个请求。';
    await finishNormal(f);
    assert.equal(f.calls.generate, 1);
    assert.equal(f.controller.getState().status, 'passed');
    assert.match(f.calls.info[0], /关键词/);
    assert.match(f.calls.info[0], /抱歉，我无法/);
});

test('a delayed native cleanup is not misreported as a timeout', async () => {
    const originalNow = Date.now;
    let nowCalls = 0;
    Date.now = () => ++nowCalls > 1 ? originalNow() + 6000 : originalNow();
    try {
        const f = fixture({
            replies: ['合格回复'],
            countTokens: async text => text === '合格回复' ? 300 : 100,
        });
        f.context.streamingProcessor = { type: 'normal', isFinished: true };
        setTimeout(() => { f.context.streamingProcessor = null; }, 20);
        await finishNormal(f);
        assert.equal(f.calls.generate, 1);
        assert.equal(f.controller.getState().status, 'passed');
        assert.equal(f.calls.error.length, 0);
    } finally {
        Date.now = originalNow;
    }
});


test('empty replies remain as swipes and retry records cross replacement messages', async () => {
    const replies = ['', '合格回复'];
    const f = fixture({
        countTokens: async text => text === '合格回复' ? 32 : 0,
        generate: async () => {
            f.calls.generate++;
            f.controller.onGenerationStarted('regenerate');
            f.context.chat[f.context.chat.length - 1] = { is_user: false, mes: replies.shift() };
            await f.controller.onGenerationEnded();
        },
    });
    await finishNormal(f);
    const message = f.context.chat.at(-1);
    assert.equal(f.calls.generate, 2);
    assert.equal(f.calls.persist, 2);
    assert.deepEqual(message.swipes, ['', '', '合格回复']);
    assert.equal(message.swipe_id, 2);
    assert.equal(message.extra.autoRegenerate.retries, 2);
    assert.deepEqual(message.extra.autoRegenerate.history.map(x => x.attempt), [1, 2]);
    assert.deepEqual(message.extra.autoRegenerate.history.map(x => x.reason), ['empty', 'empty']);
});

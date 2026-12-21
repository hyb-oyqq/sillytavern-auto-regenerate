import assert from 'node:assert/strict';
import test from 'node:test';

async function loadModule() {
    try {
        return await import('../generation-events.js');
    } catch (error) {
        if (error.code === 'ERR_MODULE_NOT_FOUND') assert.fail('generation-events module is missing');
        throw error;
    }
}

function createEmitter() {
    const listeners = new Map();
    return {
        on(type, listener) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(listener);
        },
        makeFirst(type, listener) {
            if (!listeners.has(type)) listeners.set(type, []);
            const array = listeners.get(type);
            const index = array.indexOf(listener);
            if (index >= 0) array.splice(index, 1);
            array.unshift(listener);
        },
        async emit(type) {
            for (const listener of [...(listeners.get(type) || [])]) await listener();
        },
    };
}

const types = { GENERATION_STARTED: 'started', GENERATION_ENDED: 'ended' };

test('generation end waits for retry checks before earlier competing listeners', async () => {
    const { registerGenerationEvents } = await loadModule();
    const emitter = createEmitter();
    const calls = [];
    emitter.on(types.GENERATION_ENDED, () => calls.push('competing-extension'));
    registerGenerationEvents(emitter, types, {
        onStarted() {},
        async onEnded() {
            calls.push('retry-check-started');
            await new Promise(resolve => setTimeout(resolve, 0));
            calls.push('retry-check-finished');
        },
    });
    await emitter.emit(types.GENERATION_ENDED);
    assert.deepEqual(calls, ['retry-check-started', 'retry-check-finished', 'competing-extension']);
});

test('generation start is handled before previously registered listeners', async () => {
    const { registerGenerationEvents } = await loadModule();
    const emitter = createEmitter();
    const calls = [];
    emitter.on(types.GENERATION_STARTED, () => calls.push('competing-extension'));
    registerGenerationEvents(emitter, types, {
        onStarted() { calls.push('retry-session-started'); },
        async onEnded() {},
    });
    await emitter.emit(types.GENERATION_STARTED);
    assert.deepEqual(calls, ['retry-session-started', 'competing-extension']);
});

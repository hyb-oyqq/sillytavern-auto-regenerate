# SillyTavern Auto Regenerate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建一个 SillyTavern 第三方扩展，在空回复或正文 token 低于阈值时自动调用原生重新生成，并严格限制自动重试次数。

**Architecture:** 无副作用的 `retry-policy.js` 负责设置约束和回复判定，`retry-controller.js` 负责生成会话、重试链及过期保护，`index.js` 只负责酒馆 API、事件和设置面板接线。测试直接注入聊天上下文、分词器和生成函数，不访问真实模型或网络。

**Tech Stack:** 浏览器原生 ES Modules、SillyTavern 1.19.1 扩展 API、Node.js `node:test`、`assert/strict`，无第三方运行依赖。

## Global Constraints

- 扩展项目根目录为 `AutoRegenerate/`，运行副本为 `SillyTavern/extensions/AutoRegenerate/`。
- 使用原生 `generate('regenerate')`，不追加楼层，不直接调用模型 API。
- 重试上限不包含首次生成；默认启用、默认 `minTokens = 32`、默认 `maxRetries = 3`。
- `minTokens` 为 0–10000 的整数，0 表示只拦截空回复；`maxRetries` 为 0–20 的整数。
- 数字使用 `Math.trunc` 向零取整并约束范围，非有限数字使用默认值。
- 仅计算原始 `message.mes`，调用 `getTokenCountAsync(mes, 0)`，不包含推理内容。
- 空字符串和纯空白始终不合格；非空正文在 `tokenCount < minTokens` 时不合格，等于阈值时通过。
- 跳过预运行、静默生成、扮演用户和首条问候；停止、切换聊天、滑动、编辑、删除和禁用设置必须阻止后续误重试。
- 不修改 SillyTavern 核心、Docker 配置、现有聊天数据或其他扩展。
- 所有实现文件放在当前工作区内，不引入第三方运行依赖。

---

### Task 1: 项目骨架、设置约束与回复判定

**Files:**
- Create: `AutoRegenerate/package.json`
- Create: `AutoRegenerate/.gitignore`
- Create: `AutoRegenerate/retry-policy.js`
- Create: `AutoRegenerate/tests/retry-policy.test.js`

**Interfaces:**
- Consumes: SillyTavern 风格的原始设置对象和 `countTokens(text, 0)`。
- Produces: `DEFAULT_SETTINGS`、`normalizeSettings(value)`、`evaluateMessage(message, settings, countTokens)`；判定返回 `{ status, reason, text, tokenCount, error? }`，其中 `status` 为 `pass`、`retry` 或 `error`。

- [ ] **Step 1: 创建无依赖测试脚本和忽略规则**

写入 `package.json`：

```json
{
  "name": "sillytavern-auto-regenerate",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test tests/*.test.js",
    "check": "node --check index.js && node --check retry-policy.js && node --check retry-controller.js"
  }
}
```

写入 `.gitignore`：

```gitignore
node_modules/
.DS_Store
*.log
```

- [ ] **Step 2: 编写判定与设置约束的失败测试**

写入 `tests/retry-policy.test.js`：

```js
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
```

- [ ] **Step 3: 运行测试并确认因模块缺失而失败**

Run: `cd AutoRegenerate && npm test`
Expected: FAIL，错误包含 `Cannot find module` 和 `retry-policy.js`。

- [ ] **Step 4: 实现设置约束与回复判定**

写入 `retry-policy.js`：

```js
export const DEFAULT_SETTINGS = Object.freeze({ enabled: true, minTokens: 32, maxRetries: 3 });

function integerInRange(value, fallback, min, max) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(numeric)));
}

export function normalizeSettings(value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    return {
        enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULT_SETTINGS.enabled,
        minTokens: integerInRange(source.minTokens, DEFAULT_SETTINGS.minTokens, 0, 10000),
        maxRetries: integerInRange(source.maxRetries, DEFAULT_SETTINGS.maxRetries, 0, 20),
    };
}

export async function evaluateMessage(message, settings, countTokens) {
    const normalized = normalizeSettings(settings);
    const text = typeof message?.mes === 'string' ? message.mes : '';
    if (!text.trim()) return { status: 'retry', reason: 'empty', text, tokenCount: 0 };
    if (normalized.minTokens === 0) {
        return { status: 'pass', reason: 'threshold-disabled', text, tokenCount: null };
    }
    try {
        const tokenCount = await countTokens(text, 0);
        if (!Number.isFinite(tokenCount) || tokenCount < 0) {
            return { status: 'error', reason: 'tokenizer', text, tokenCount: null,
                error: new Error(`Invalid token count: ${tokenCount}`) };
        }
        return tokenCount < normalized.minTokens
            ? { status: 'retry', reason: 'short', text, tokenCount }
            : { status: 'pass', reason: 'long-enough', text, tokenCount };
    } catch (error) {
        return { status: 'error', reason: 'tokenizer', text, tokenCount: null, error };
    }
}
```

- [ ] **Step 5: 运行判定测试并提交**

Run: `cd AutoRegenerate && npm test`
Expected: 5 项测试全部 PASS。

```bash
git add package.json .gitignore retry-policy.js tests/retry-policy.test.js
git commit -m "feat: add reply retry policy"
```

---

### Task 2: 重试状态机与过期保护

**Files:**
- Create: `AutoRegenerate/retry-controller.js`
- Create: `AutoRegenerate/tests/retry-controller.test.js`

**Interfaces:**
- Consumes: `evaluateMessage`、`normalizeSettings`，以及注入的 `getContext()`、`getSettings()`、`countTokens(text, 0)`、`generate('regenerate')`。
- Produces: `createRetryController(dependencies)`，返回 `onGenerationStarted`、`onGenerationEnded`、`cancel`、`onMessageEdited`、`onSettingsChanged`、`getState`；状态包含 `{ status, retries, tokenCount }`。

- [ ] **Step 1: 编写重试链、上限与取消规则的失败测试**

写入 `tests/retry-controller.test.js`：

```js
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRetryController } from '../retry-controller.js';

function fixture(overrides = {}) {
    const context = { chatId: 'chat-a', chat: [
        { is_user: true, mes: '问题' },
        { is_user: false, mes: '' },
    ] };
    const settings = { enabled: true, minTokens: 32, maxRetries: 3 };
    const calls = { generate: 0, tokens: 0, info: [], error: [], success: [], warning: [] };
    const replies = overrides.replies || [];
    const controller = createRetryController({
        getContext: () => context,
        getSettings: () => settings,
        countTokens: overrides.countTokens || (async () => { calls.tokens++; return 1; }),
        generate: overrides.generate || (async type => {
            calls.generate++;
            assert.equal(type, 'regenerate');
            controller.onGenerationStarted('regenerate');
            context.chat.at(-1).mes = replies.length ? replies.shift() : '';
            await controller.onGenerationEnded();
        }),
        notify: {
            info: text => calls.info.push(text), error: text => calls.error.push(text),
            success: text => calls.success.push(text), warning: text => calls.warning.push(text),
        },
        logger: { error() {} },
    });
    return { context, settings, calls, controller };
}

async function finishNormal(f) {
    f.controller.onGenerationStarted('normal');
    await f.controller.onGenerationEnded();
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
    f.controller.onGenerationStarted('normal');
    const first = f.controller.onGenerationEnded();
    const second = f.controller.onGenerationEnded();
    release(); await Promise.all([first, second]);
    assert.equal(f.calls.generate, 1);
});

test('a synchronous generation failure clears pending state and reports error', async () => {
    const f = fixture({ generate: () => { f.calls.generate++; throw new Error('busy'); } });
    await finishNormal(f);
    assert.equal(f.controller.getState().status, 'error');
    assert.equal(f.calls.error.length, 1);
    await f.controller.onGenerationEnded();
    assert.equal(f.calls.generate, 1);
});
```

- [ ] **Step 2: 运行测试并确认因状态机缺失而失败**

Run: `cd AutoRegenerate && npm test`
Expected: 新增测试 FAIL，错误包含 `Cannot find module` 和 `retry-controller.js`。

- [ ] **Step 3: 实现生成会话、重试链与取消保护**

写入 `retry-controller.js`：

```js
import { evaluateMessage, normalizeSettings } from './retry-policy.js';

const TRACKED_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue']);

export function createRetryController({ getContext, getSettings, countTokens, generate,
    notify = {}, logger = console, onStatus = () => {} }) {
    let session = null;
    let pending = null;
    let state = { status: 'idle', retries: 0, tokenCount: null };

    function publish(status, retries = session?.retries || 0, tokenCount = null) {
        state = { status, retries, tokenCount };
        onStatus({ ...state });
    }

    function cancel(reason = 'cancelled') {
        const retries = session?.retries || pending?.retries || state.retries || 0;
        session = null;
        pending = null;
        publish(reason === 'ignored' ? 'idle' : 'cancelled', retries);
    }

    function isCurrent(snapshot) {
        const context = getContext();
        if (session !== snapshot || context.chat !== snapshot.chat || context.chatId !== snapshot.chatId) return false;
        if (!snapshot.message) return true;
        return snapshot.targetIndex === context.chat.length - 1
            && context.chat[snapshot.targetIndex] === snapshot.message
            && snapshot.message.mes === snapshot.text;
    }

    function generationFailed(error, marker) {
        if (pending === marker) pending = null;
        if (session === marker.owner || session?.origin === marker) session = null;
        publish('error', marker.retries);
        logger.error('[AutoRegenerate] Regeneration failed', error);
        notify.error?.(`自动重新生成失败：${error?.message || error}`);
    }

    function onGenerationStarted(type, _options = {}, dryRun = false) {
        if (dryRun) return;
        if (!TRACKED_TYPES.has(type)) { cancel('ignored'); return; }
        const context = getContext();
        const candidate = pending;
        const automatic = type === 'regenerate' && candidate
            && context.chat === candidate.chat && context.chatId === candidate.chatId
            && context.chat[candidate.index] === candidate.message;
        pending = null;
        session = {
            chat: context.chat, chatId: context.chatId, type,
            retries: automatic ? candidate.retries : 0,
            origin: automatic ? candidate : null,
            checking: false, message: null, targetIndex: -1, text: '',
        };
        publish('generating', session.retries);
    }

    async function onGenerationEnded() {
        const current = session;
        if (!current || current.checking) return;
        current.checking = true;
        publish('checking', current.retries);
        const context = getContext();
        if (context.chat !== current.chat || context.chatId !== current.chatId) { cancel('stale'); return; }
        const index = context.chat.length - 1;
        const message = context.chat[index];
        if (!message || message.is_user || message.is_system) { session = null; publish('idle'); return; }
        current.message = message;
        current.targetIndex = index;
        current.text = typeof message.mes === 'string' ? message.mes : '';

        const result = await evaluateMessage(message, getSettings(), countTokens);
        if (!isCurrent(current)) { if (session === current) cancel('stale'); return; }
        if (!normalizeSettings(getSettings()).enabled) { cancel('disabled'); return; }
        if (result.status === 'error') {
            session = null;
            publish('error', current.retries);
            logger.error('[AutoRegenerate] Token count failed', result.error);
            notify.error?.(`无法计算回复 token：${result.error?.message || result.error}`);
            return;
        }
        if (result.status === 'pass') {
            const retries = current.retries;
            session = null;
            publish('passed', retries, result.tokenCount);
            if (retries > 0) notify.success?.(`重新生成成功，当前回复 ${result.tokenCount ?? '已达标'} tokens`);
            return;
        }

        const settings = normalizeSettings(getSettings());
        if (current.retries >= settings.maxRetries) {
            session = null;
            publish('capped', current.retries, result.tokenCount);
            notify.warning?.(`已达到自动重试上限（${current.retries}/${settings.maxRetries}），保留最后一次回复`);
            return;
        }

        const marker = {
            owner: current, chat: current.chat, chatId: current.chatId,
            message, index, text: current.text, retries: current.retries + 1,
        };
        pending = marker;
        publish('retrying', marker.retries, result.tokenCount);
        const reason = result.reason === 'empty' ? '空回复' : `回复仅 ${result.tokenCount} tokens`;
        notify.info?.(`${reason}，正在自动重新生成（${marker.retries}/${settings.maxRetries}）`);
        try {
            Promise.resolve(generate('regenerate')).catch(error => generationFailed(error, marker));
        } catch (error) {
            generationFailed(error, marker);
        }
    }

    function onMessageEdited(index) {
        if (session?.targetIndex === Number(index) || pending?.index === Number(index)) cancel('edited');
    }

    function onSettingsChanged() {
        if (!normalizeSettings(getSettings()).enabled) cancel('disabled');
    }

    return {
        onGenerationStarted, onGenerationEnded, cancel, onMessageEdited, onSettingsChanged,
        getState: () => ({ ...state }),
    };
}
```

- [ ] **Step 4: 运行全部测试并修复断言或实现偏差**

Run: `cd AutoRegenerate && npm test`
Expected: Task 1 的 5 项和 Task 2 的 9 项测试全部 PASS；若测试暴露实现错误，先修改实现，不放宽上限、阈值或过期保护断言。

- [ ] **Step 5: 提交状态机**

```bash
git add retry-controller.js tests/retry-controller.test.js
git commit -m "feat: add guarded regeneration controller"
```

---

### Task 3: SillyTavern 清单、设置面板与事件接线

**Files:**
- Create: `AutoRegenerate/manifest.json`
- Create: `AutoRegenerate/index.js`
- Create: `AutoRegenerate/settings.html`
- Create: `AutoRegenerate/style.css`

**Interfaces:**
- Consumes: Task 1 的 `normalizeSettings` 和 Task 2 的 `createRetryController`。
- Consumes: SillyTavern `getContext()`、`renderExtensionTemplateAsync`、`extension_settings`、`eventSource`、`event_types`、`saveSettingsDebounced`。
- Produces: 可由 SillyTavern 1.19.1 加载的第三方扩展，设置键为 `extension_settings.AutoRegenerate`。

- [ ] **Step 1: 写入扩展清单**

写入 `manifest.json`：

```json
{
  "display_name": "短回复自动重试",
  "loading_order": 25,
  "requires": [],
  "optional": [],
  "js": "index.js",
  "css": "style.css",
  "author": "小淇",
  "version": "1.0.0"
}
```

- [ ] **Step 2: 写入设置面板和样式**

写入 `settings.html`：

```html
<div class="inline-drawer auto-regenerate-settings">
    <div class="inline-drawer-toggle inline-drawer-header">
        <div class="inline-drawer-icon fa-solid fa-rotate-right"></div>
        <div>短回复自动重试</div>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
        <label class="checkbox_label" for="auto_regenerate_enabled">
            <input id="auto_regenerate_enabled" type="checkbox" />
            <span>启用空回复与短回复自动重试</span>
        </label>
        <label for="auto_regenerate_min_tokens">最低正文 token（0 表示只检查空回复）</label>
        <input id="auto_regenerate_min_tokens" class="text_pole" type="number" min="0" max="10000" step="1" />
        <label for="auto_regenerate_max_retries">自动重试上限（不含首次生成）</label>
        <input id="auto_regenerate_max_retries" class="text_pole" type="number" min="0" max="20" step="1" />
        <small>使用酒馆当前分词器计算原始正文，不包含推理内容；不合格结果保留在滑动分支中。</small>
        <div id="auto_regenerate_status" class="auto-regenerate-status" aria-live="polite">状态：空闲</div>
    </div>
</div>
```

写入 `style.css`：

```css
.auto-regenerate-settings .inline-drawer-content {
    display: flex;
    flex-direction: column;
    gap: 0.65em;
}

.auto-regenerate-settings input[type="number"] {
    width: 12em;
    max-width: 100%;
}

.auto-regenerate-status {
    padding: 0.5em;
    border-radius: 0.4em;
    background: var(--black30a);
    font-size: 0.9em;
}
```

- [ ] **Step 3: 写入酒馆 API、事件和设置接线**

写入 `index.js`：

```js
import { extension_settings, getContext, renderExtensionTemplateAsync } from '../../../extensions.js';
import { event_types, eventSource, saveSettingsDebounced } from '../../../../script.js';
import { createRetryController } from './retry-controller.js';
import { normalizeSettings } from './retry-policy.js';

const KEY = 'AutoRegenerate';
const STATUS_LABELS = {
    idle: '空闲', generating: '生成中', checking: '检查回复', retrying: '自动重试',
    passed: '已达标', capped: '达到上限', cancelled: '已取消', error: '发生错误',
};

function extensionFolder() {
    const match = new URL(import.meta.url).pathname.match(/\/scripts\/extensions\/(.+)\/index\.js$/);
    return match ? match[1] : 'third-party/AutoRegenerate';
}

function readSettings() {
    extension_settings[KEY] = normalizeSettings(extension_settings[KEY]);
    return extension_settings[KEY];
}

function renderStatus(state) {
    const element = document.getElementById('auto_regenerate_status');
    if (!element) return;
    const retryText = state.retries ? `，已重试 ${state.retries} 次` : '';
    const tokenText = Number.isFinite(state.tokenCount) ? `，${state.tokenCount} tokens` : '';
    element.textContent = `状态：${STATUS_LABELS[state.status] || state.status}${retryText}${tokenText}`;
}

function syncControls() {
    const settings = readSettings();
    document.getElementById('auto_regenerate_enabled').checked = settings.enabled;
    document.getElementById('auto_regenerate_min_tokens').value = settings.minTokens;
    document.getElementById('auto_regenerate_max_retries').value = settings.maxRetries;
}

function bindControls(controller) {
    const enabled = document.getElementById('auto_regenerate_enabled');
    const minTokens = document.getElementById('auto_regenerate_min_tokens');
    const maxRetries = document.getElementById('auto_regenerate_max_retries');
    enabled.addEventListener('change', () => {
        readSettings().enabled = enabled.checked;
        saveSettingsDebounced();
        controller.onSettingsChanged();
    });
    for (const [element, key] of [[minTokens, 'minTokens'], [maxRetries, 'maxRetries']]) {
        element.addEventListener('change', () => {
            const settings = readSettings();
            settings[key] = normalizeSettings({ ...settings, [key]: element.value })[key];
            saveSettingsDebounced();
            syncControls();
            controller.onSettingsChanged();
        });
    }
}

jQuery(async () => {
    try {
        readSettings();
        const controller = createRetryController({
            getContext,
            getSettings: readSettings,
            countTokens: (text, padding) => getContext().getTokenCountAsync(text, padding),
            generate: (type, options) => getContext().generate(type, options),
            notify: globalThis.toastr,
            logger: console,
            onStatus: renderStatus,
        });
        eventSource.on(event_types.GENERATION_STARTED, controller.onGenerationStarted);
        eventSource.on(event_types.GENERATION_ENDED, () => void controller.onGenerationEnded());
        eventSource.on(event_types.GENERATION_STOPPED, () => controller.cancel('stopped'));
        eventSource.on(event_types.CHAT_CHANGED, () => controller.cancel('chat-changed'));
        eventSource.on(event_types.MESSAGE_SWIPED, () => controller.cancel('swiped'));
        eventSource.on(event_types.MESSAGE_EDITED, controller.onMessageEdited);
        eventSource.on(event_types.MESSAGE_DELETED, () => controller.cancel('deleted'));

        const html = await renderExtensionTemplateAsync(extensionFolder(), 'settings');
        const mount = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!mount) throw new Error('找不到扩展设置挂载点');
        mount.insertAdjacentHTML('beforeend', html);
        syncControls();
        bindControls(controller);
        renderStatus(controller.getState());
        console.log('[AutoRegenerate] ready');
    } catch (error) {
        console.error('[AutoRegenerate] initialization failed', error);
        globalThis.toastr?.error?.(`短回复自动重试加载失败：${error?.message || error}`);
    }
});
```

- [ ] **Step 4: 执行语法与自动化检查**

Run: `cd AutoRegenerate && npm run check && npm test`
Expected: 三个入口及模块语法检查通过，14 项测试全部 PASS。

- [ ] **Step 5: 提交可加载扩展**

```bash
git add manifest.json index.js settings.html style.css
git commit -m "feat: add SillyTavern extension UI and wiring"
```

---

### Task 4: 使用说明、安装副本与最终验证

**Files:**
- Create: `AutoRegenerate/README.md`
- Create: `SillyTavern/extensions/AutoRegenerate/manifest.json`
- Create: `SillyTavern/extensions/AutoRegenerate/index.js`
- Create: `SillyTavern/extensions/AutoRegenerate/retry-policy.js`
- Create: `SillyTavern/extensions/AutoRegenerate/retry-controller.js`
- Create: `SillyTavern/extensions/AutoRegenerate/settings.html`
- Create: `SillyTavern/extensions/AutoRegenerate/style.css`
- Create: `SillyTavern/extensions/AutoRegenerate/README.md`

**Interfaces:**
- Consumes: Task 1–3 的全部实现与测试。
- Produces: 当前 Docker 挂载目录中的可加载运行副本，以及可复核的验证结果。

- [ ] **Step 1: 编写安装与行为说明**

写入 `README.md`：

```markdown
# 短回复自动重试

适用于 SillyTavern 1.19.1 的第三方扩展。前台 AI 回复为空、仅含空白，或原始正文 token 数低于阈值时，自动调用原生“重新生成”。不合格结果保留在当前楼层的滑动分支中。

## 设置

- **启用**：默认开启。
- **最低正文 token**：默认 32，范围 0–10000；0 表示只拦截空回复。
- **自动重试上限**：默认 3，范围 0–20；不包含首次生成，0 表示不自动重试。

token 使用酒馆当前分词器计算，只统计原始 `mes`，不包含推理内容。停止生成、切换聊天、切换滑动分支、编辑或删除目标消息会取消当前重试链。静默生成、预运行和扮演用户不会触发本扩展。

## 安装

将本目录复制到 SillyTavern 的 `public/scripts/extensions/third-party/AutoRegenerate`，刷新页面并在扩展面板中确认“短回复自动重试”已启用。当前 Docker 部署直接复制到宿主机的 `SillyTavern/extensions/AutoRegenerate`。

## 开发验证

```bash
npm run check
npm test
```

测试不需要模型、网络或第三方依赖。
```

- [ ] **Step 2: 同步运行副本并逐文件核对**

Run:

```bash
mkdir -p SillyTavern/extensions/AutoRegenerate
cp AutoRegenerate/{manifest.json,index.js,retry-policy.js,retry-controller.js,settings.html,style.css,README.md} SillyTavern/extensions/AutoRegenerate/
for file in manifest.json index.js retry-policy.js retry-controller.js settings.html style.css README.md; do cmp "AutoRegenerate/$file" "SillyTavern/extensions/AutoRegenerate/$file" || exit 1; done
```

Expected: 命令退出码为 0，`cmp` 无输出，七个运行文件逐字节一致。

- [ ] **Step 3: 执行最终静态检查、完整测试和仓库状态检查**

Run:

```bash
cd AutoRegenerate
npm run check
npm test
git status --short
```

Expected: 语法检查通过，14 项测试全部 PASS；提交前 `git status --short` 仅显示 `README.md` 和本计划文档等尚未提交文件，不出现意外源码改动。

- [ ] **Step 4: 检查可用实际验收环境并如实记录**

Run: `docker ps --filter name=sillytavern --format '{{.Names}} {{.Status}}'`
Expected: 若容器可用，返回 `sillytavern` 及运行状态，再在浏览器验证加载、设置持久化、流式、非流式、滑动分支与停止按钮；若 Docker 守护进程不可用，保留错误输出并在交付说明中明确“实际界面验收未执行”，不声称界面测试通过。

- [ ] **Step 5: 提交文档和计划**

```bash
git add README.md docs/superpowers/plans/2026-12-21-auto-regenerate.md
git commit -m "docs: add usage and implementation plan"
git status --short
```

Expected: 工作区干净，最终提交包含使用说明和实现计划。

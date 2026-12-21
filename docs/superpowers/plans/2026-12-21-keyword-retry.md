# 关键词自动重试 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在保留空回复和普通短回复重试的基础上，按可编辑关键词及独立 token 阈值触发原生自动重试。

**Architecture:** `retry-policy.js` 负责设置归一化与单次分词判定，`retry-controller.js` 只新增关键词通知并复用原重试链，`index.js` 和 `settings.html` 负责设置持久化。测试先复现缺失行为，再写最小实现；最后同步原酒馆做真实流式验收。

**Tech Stack:** 原生 JavaScript ES Modules、SillyTavern 扩展 API、Node.js `node:test`。

## Global Constraints

- 工作目录固定为 `/Users/ouyangqiqi/Desktop/my-code-project/sillytavern-docker/AutoRegenerate`，不使用子代理。
- 任一规则命中即重试，空回复始终重试，所有规则共享 `maxRetries`。
- `keywordMinTokens` 默认 256、范围 0–10000，`keywords` 默认使用设计文档中的六个完整拒绝短语。
- 只检查原始 `mes`，匹配忽略大小写，关键词去首尾空白并去重，token 只计算一次。
- 不修改 API、流式开关、正则、其他扩展或用户聊天内容；真实测试临时设置必须恢复。

---

### Task 1: 固化已经通过真实验收的流式修复

**Files:**
- Modify: `retry-controller.js`
- Test: `tests/retry-controller.test.js`

**Interfaces:**
- Consumes: `getContext().streamingProcessor` 和现有 `generate('regenerate')`。
- Produces: 等待旧流式处理器释放、可被后续关键词规则复用的安全重试链。

- [ ] **Step 1: 运行现有回归测试**

Run: `npm run check && npm test`
Expected: 19 项测试全部通过。

- [ ] **Step 2: 单独提交流式修复**

```bash
git add retry-controller.js tests/retry-controller.test.js
git commit -m "fix: wait for native streaming processor release"
```

Expected: 只提交流式等待修复及其两个竞态测试，不包含关键词实现。

### Task 2: 关键词设置与判定策略

**Files:**
- Modify: `retry-policy.js`
- Test: `tests/retry-policy.test.js`

**Interfaces:**
- Consumes: `normalizeSettings(value)`、`evaluateMessage(message, settings, countTokens)`。
- Produces: `keywordMinTokens: number`、`keywords: string[]`，以及 `result.reason === 'keyword'` 时的 `result.matchedKeyword: string`。

- [ ] **Step 1: 先添加失败测试**

在 `tests/retry-policy.test.js` 增加以下测试，并把零阈值旧测试的设置改为 `{ minTokens: 0, keywords: [] }`，使其明确测试“全部阈值规则关闭”：

```js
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
```

同步更新归一化测试的期望对象，使其包含 `keywordMinTokens: 256` 和 `DEFAULT_SETTINGS.keywords` 对应的六个关键词。

- [ ] **Step 2: 验证测试因功能缺失而失败**

Run: `node --test tests/retry-policy.test.js`
Expected: 新关键词测试失败，失败原因是缺少关键词设置或没有返回 `keyword`，不是测试语法错误。

- [ ] **Step 3: 实现最小策略修改**

在 `retry-policy.js` 使用以下完整判定结构，并保留现有 `integerInRange`：

```js
export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    minTokens: 32,
    keywordMinTokens: 256,
    keywords: Object.freeze([
        '抱歉，我无法', '对不起，我无法', '作为AI语言模型', '作为一个AI语言模型',
        'I can\'t assist', 'I cannot assist',
    ]),
    maxRetries: 3,
});

function normalizeKeywords(value) {
    const source = Array.isArray(value) ? value : DEFAULT_SETTINGS.keywords;
    return [...new Set(source
        .filter(keyword => typeof keyword === 'string')
        .map(keyword => keyword.trim())
        .filter(Boolean))];
}

export function normalizeSettings(value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    return {
        enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULT_SETTINGS.enabled,
        minTokens: integerInRange(source.minTokens, DEFAULT_SETTINGS.minTokens, 0, 10000),
        keywordMinTokens: integerInRange(source.keywordMinTokens, DEFAULT_SETTINGS.keywordMinTokens, 0, 10000),
        keywords: normalizeKeywords(source.keywords),
        maxRetries: integerInRange(source.maxRetries, DEFAULT_SETTINGS.maxRetries, 0, 20),
    };
}
```

`evaluateMessage` 保留空正文优先逻辑；非空正文在两个规则都关闭时直接通过，否则只分词一次，再按以下顺序返回：

```js
if (tokenCount < normalized.minTokens) {
    return { status: 'retry', reason: 'short', text, tokenCount };
}
const foldedText = text.toLocaleLowerCase();
const matchedKeyword = normalized.keywords.find(keyword =>
    foldedText.includes(keyword.toLocaleLowerCase()));
if (matchedKeyword && tokenCount < normalized.keywordMinTokens) {
    return { status: 'retry', reason: 'keyword', text, tokenCount, matchedKeyword };
}
return { status: 'pass', reason: 'long-enough', text, tokenCount };
```

直接通过的条件必须是：

```js
const keywordRuleEnabled = normalized.keywordMinTokens > 0 && normalized.keywords.length > 0;
if (normalized.minTokens === 0 && !keywordRuleEnabled) {
    return { status: 'pass', reason: 'threshold-disabled', tokenCount: null };
}
```

- [ ] **Step 4: 运行策略测试和完整测试**

Run: `node --test tests/retry-policy.test.js && npm test`
Expected: 策略测试及既有测试全部通过。

- [ ] **Step 5: 提交策略**

```bash
git add retry-policy.js tests/retry-policy.test.js
git commit -m "feat: add keyword retry policy"
```

### Task 3: 设置界面、通知与说明

**Files:**
- Modify: `index.js`
- Modify: `settings.html`
- Modify: `retry-controller.js`
- Modify: `README.md`
- Test: `tests/retry-controller.test.js`

**Interfaces:**
- Consumes: Task 2 的 `keywordMinTokens`、`keywords`、`matchedKeyword`。
- Produces: 设置 ID `auto_regenerate_keyword_min_tokens`、`auto_regenerate_keywords`，以及关键词原因通知。

- [ ] **Step 1: 添加控制器失败测试**

```js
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
```

Run: `node --test tests/retry-controller.test.js`
Expected: 新测试的通知断言失败，因为旧通知把关键词原因显示成普通短回复。

- [ ] **Step 2: 实现关键词通知**

将 `retry-controller.js` 的单一 `reason` 表达式替换为：

```js
const reason = result.reason === 'empty'
    ? '空回复'
    : result.reason === 'keyword'
        ? `命中关键词“${result.matchedKeyword}”，回复仅 ${result.tokenCount} tokens`
        : `回复仅 ${result.tokenCount} tokens`;
```

- [ ] **Step 3: 添加设置控件和持久化**

在 `settings.html` 的最低正文 token 输入框后加入：

```html
<label for="auto_regenerate_keyword_min_tokens">关键词触发 token 上限（0 表示关闭关键词规则）</label>
<input id="auto_regenerate_keyword_min_tokens" class="text_pole" type="number" min="0" max="10000" step="1" />
<label for="auto_regenerate_keywords">重试关键词（每行一个，留空表示关闭）</label>
<textarea id="auto_regenerate_keywords" class="text_pole" rows="5"></textarea>
```

在 `index.js` 的 `syncControls()` 中同步两个值，在 `bindControls()` 开头声明 `const keywordMinTokens = document.getElementById('auto_regenerate_keyword_min_tokens');`，把它加入数值控件循环，并为关键词框绑定 `change`：

```js
document.getElementById('auto_regenerate_keyword_min_tokens').value = settings.keywordMinTokens;
document.getElementById('auto_regenerate_keywords').value = settings.keywords.join('\n');
```

```js
const keywords = document.getElementById('auto_regenerate_keywords');
keywords.addEventListener('change', () => {
    const settings = readSettings();
    settings.keywords = normalizeSettings({ ...settings, keywords: keywords.value.split(/\r?\n/) }).keywords;
    saveSettingsDebounced();
    syncControls();
    controller.onSettingsChanged();
});
```

把普通短回复输入框之后的数值控件循环改为包含 `[keywordMinTokens, 'keywordMinTokens']`，读取该元素的方式与现有两个数值框一致。

README 增加关键词设置、默认阈值、匹配方式和“任一规则命中即重试”的说明。

- [ ] **Step 4: 完整自动验证**

Run: `npm run check && npm test && git diff --check`
Expected: 所有测试通过，无语法或空白错误。

- [ ] **Step 5: 提交功能**

```bash
git add index.js settings.html retry-controller.js tests/retry-controller.test.js README.md
git commit -m "feat: add configurable keyword retry triggers"
```

### Task 4: 真实酒馆验收与发布

**Files:**
- Modify: `manifest.json`
- Modify: `package.json`
- Modify: `README.md`
- Runtime copy: `../SillyTavern/extensions/AutoRegenerate/`

**Interfaces:**
- Consumes: Tasks 1–3 的完整扩展。
- Produces: 版本 1.1.0、真实运行副本及推送到 `origin/main` 的发布提交。

- [ ] **Step 1: 同步运行副本并刷新页面**

```bash
cp index.js retry-policy.js retry-controller.js settings.html manifest.json ../SillyTavern/extensions/AutoRegenerate/
```

刷新原酒馆，确认扩展状态出现，新增控件显示 256 和六个默认关键词；确认原设置仍为 `minTokens: 32`、`maxRetries: 3`，流式开关不变。

- [ ] **Step 2: 真实关键词重试验收**

在当前真实聊天最后一条 AI 回复上，通过设置面板临时加入该回复实际包含的一个普通词语，并把关键词阈值设为 10000、重试上限设为 1；使用原生 `regenerate` 触发测试。由于首轮新回复不保证包含该词，测试关键词应选取当前原始回复中实际存在且不会在提示词中要求复现的词语；若未命中，不得伪报成功，改用受控策略测试与真实空短回复测试分别验证。

观察事件时间线、终端错误和聊天 JSONL：只有命中时才允许自动重试，旧处理器必须先释放，最终回复必须落盘，不能出现 `script.js:5396` 或其他扩展异常。

- [ ] **Step 3: 恢复设置并清理观察器**

恢复 `minTokens: 32`、`keywordMinTokens: 256`、默认关键词、`maxRetries: 3`，清除诊断 interval、事件监听和 `Debugger`，停止临时日志跟随任务，但保留 Docker 和当前页面。

- [ ] **Step 4: 更新版本并最终验证**

把 `manifest.json` 和 `package.json` 版本改为 `1.1.0`，README 记录流式等待修复和关键词功能，然后运行：

Run: `npm run check && npm test && git diff --check`
Expected: 全部测试通过。

- [ ] **Step 5: 提交、推送并核对**

```bash
git add manifest.json package.json README.md docs/superpowers/plans/2026-12-21-keyword-retry.md
git commit -m "docs: release keyword retry version 1.1.0"
git push origin main
git status --short
git rev-parse HEAD
git rev-parse origin/main
```

Expected: 两个提交哈希一致，工作区干净，原酒馆保持运行。

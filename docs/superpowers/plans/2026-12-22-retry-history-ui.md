# 设置界面与消息重试记录 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 优化设置文本和左对齐布局，为 AI 消息增加可持久化的重试记录弹窗，并保证空回复保留在滑动分支。

**Architecture:** 新建 `retry-history.js` 管理消息 `extra.autoRegenerate`，控制器只负责在自动重试链中追加和传递记录。新建 `message-history.js` 负责原生消息按钮与安全 DOM 弹窗，`index.js` 通过酒馆事件连接两部分并调用原生聊天保存。

**Tech Stack:** JavaScript ES Modules、SillyTavern 消息与弹窗 API、Node.js `node:test`。

## Global Constraints

- 工作目录固定为 `/Users/ouyangqiqi/Desktop/my-code-project/sillytavern-docker/AutoRegenerate`，不使用子代理。
- 记录只保存原因、Token、关键词、次数和时间，不复制正文；空字符串不得从滑动分支过滤。
- 动态文本使用 `textContent`，消息按钮幂等插入 `.extraMesButtons`，不得覆盖其他扩展按钮。
- 保留现有流式等待、取消保护、关键词规则和重试上限，不修改 API、正则或其他扩展。
- 版本更新为 1.2.0，真实验收后恢复设置并保持 Docker 运行。

---

### Task 1: 持久化记录与空分支保护

**Files:**
- Create: `retry-history.js`
- Create: `tests/retry-history.test.js`
- Modify: `retry-controller.js`
- Modify: `tests/retry-controller.test.js`

**Interfaces:**
- Produces: `getRetryHistory(message)`、`setRetryHistory(message, history)`、`appendRetryHistory(message, result, attempt)`。
- Consumes: 控制器新增可选 `persist = async () => {}`，自动会话新增 `history`，自动重试标记新增 `history`。

- [ ] **Step 1: 写失败的数据测试**

```js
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
```

在控制器测试增加“两个空回复都保留并累计两次记录”的用例，期望最终 `swipes` 为 `['', '', '合格回复']`、`extra.autoRegenerate.retries === 2`、原因均为 `empty`，并验证 `persist` 在两次替换消息完成后各调用一次。

- [ ] **Step 2: 验证测试失败**

Run: `node --test tests/retry-history.test.js tests/retry-controller.test.js`
Expected: 新模块不存在或记录断言失败，既有 25 项测试保持通过。

- [ ] **Step 3: 实现记录模块**

```js
export function getRetryHistory(message) {
    const history = message?.extra?.autoRegenerate?.history;
    return Array.isArray(history) ? structuredClone(history) : [];
}

export function setRetryHistory(message, history) {
    if (!message || typeof message !== 'object') return;
    if (!message.extra || typeof message.extra !== 'object') message.extra = {};
    const clone = structuredClone(history);
    message.extra.autoRegenerate = { retries: clone.length, history: clone };
}

export function appendRetryHistory(message, result, attempt) {
    const history = getRetryHistory(message);
    history.push({
        attempt,
        reason: result.reason,
        tokenCount: result.tokenCount,
        matchedKeyword: result.matchedKeyword ?? null,
        at: new Date().toISOString(),
    });
    setRetryHistory(message, history);
    return history;
}
```

控制器在自动会话上携带 `history`，在新消息上先 `setRetryHistory` 再恢复滑动分支，并 `await persist()`；创建自动重试标记时用 `appendRetryHistory` 写入被拒绝消息，同时把返回的完整记录交给下一次会话。初次生成没有自动来源时不添加空记录。

- [ ] **Step 4: 验证并提交**

Run: `npm run check && npm test`
Expected: 全部测试通过，空字符串分支数量与记录次数准确。

```bash
git add retry-history.js tests/retry-history.test.js retry-controller.js tests/retry-controller.test.js
git commit -m "feat: persist retry history and empty swipes"
```

### Task 2: 消息菜单与原生弹窗

**Files:**
- Create: `message-history.js`
- Modify: `index.js`
- Modify: `style.css`

**Interfaces:**
- Produces: `ensureRetryHistoryButtons(chat, messageId)` 和 `showRetryHistory(message)`。
- Consumes: `getRetryHistory(message)`、酒馆 `callGenericPopup`、`POPUP_TYPE.DISPLAY`。

- [ ] **Step 1: 实现幂等按钮**

```js
export function ensureRetryHistoryButtons(chat, messageId = null) {
    const selector = messageId === null ? '#chat .mes' : `#chat .mes[mesid="${Number(messageId)}"]`;
    for (const element of document.querySelectorAll(selector)) {
        const id = Number(element.getAttribute('mesid'));
        const message = chat?.[id];
        if (!message || message.is_user || message.is_system) continue;
        const holder = element.querySelector('.mes_buttons .extraMesButtons');
        if (!holder || holder.querySelector('.auto-regenerate-history')) continue;
        const button = document.createElement('div');
        button.className = 'mes_button auto-regenerate-history fa-solid fa-clock-rotate-left interactable';
        button.title = '查看自动重试记录';
        button.setAttribute('aria-label', button.title);
        button.setAttribute('role', 'button');
        button.tabIndex = 0;
        holder.append(button);
    }
}
```

- [ ] **Step 2: 实现安全弹窗**

`showRetryHistory` 创建容器、标题和有序列表，标题为“本消息共自动重试 N 次”；无记录时显示“本消息没有自动重试记录”。每项依次展示 `第 N 次：空回复／短回复／命中关键词`、Token 和本地时间，所有动态值只用 `textContent`。最后调用：

```js
await callGenericPopup(container, POPUP_TYPE.DISPLAY, '', { wide: true, okButton: '关闭' });
```

- [ ] **Step 3: 连接事件与原生保存**

`index.js` 从 `../../../../script.js` 额外导入 `saveChatConditional`，控制器传入 `persist: saveChatConditional`。监听 `CHARACTER_MESSAGE_RENDERED` 调用按钮扫描，初始化后扫描现有消息；文档点击事件只处理 `.auto-regenerate-history`，从最近 `.mes` 的 `mesid` 找到消息并打开弹窗。

- [ ] **Step 4: 检查并提交**

Run: `npm run check && npm test && git diff --check`
Expected: 无语法错误，全部测试通过。

```bash
git add message-history.js index.js style.css
git commit -m "feat: add message retry history popup"
```

### Task 3: 设置文案与左对齐样式

**Files:**
- Modify: `settings.html`
- Modify: `style.css`
- Modify: `README.md`

**Interfaces:**
- Consumes: 既有设置 ID，不修改绑定逻辑。

- [ ] **Step 1: 修改设置模板**

删除旋转图标，标题改为“自动重试”，复选框改为“启用自动重试”。字段使用“短回复阈值（token，0 = 仅检查空回复）”“关键词触发阈值（token，0 = 关闭）”“重试关键词（每行一个）”“最多自动重试次数（不含首次生成）”。底部说明包含滑动分支和消息重试记录入口。

- [ ] **Step 2: 添加明确布局**

```css
.auto-regenerate-settings .inline-drawer-header,
.auto-regenerate-settings .inline-drawer-content,
.auto-regenerate-settings label,
.auto-regenerate-settings small {
    text-align: left;
}

.auto-regenerate-settings .auto-regenerate-title {
    flex: 1;
    text-align: left;
}

.auto-regenerate-settings .checkbox_label {
    justify-content: flex-start;
}

.auto-regenerate-settings textarea {
    width: 100%;
    resize: vertical;
}
```

- [ ] **Step 3: 更新说明并提交**

README 增加记录弹窗、持久化和空分支说明，然后运行 `npm run check && npm test`，提交：

```bash
git add settings.html style.css README.md
git commit -m "feat: clarify settings and retry history UI"
```

### Task 4: 实机验收与发布

**Files:**
- Modify: `manifest.json`
- Modify: `package.json`
- Modify: `README.md`
- Runtime copy: `../SillyTavern/extensions/AutoRegenerate/`

- [ ] **Step 1: 同步并检查界面**

复制全部运行文件到原酒馆，刷新页面，确认标题无旋转图标且全部左对齐，既有消息出现重试记录按钮，点击无记录消息显示 0 次。

- [ ] **Step 2: 受控空回复与真实重试**

将首轮 `/api/backends/chat-completions` 响应临时替换为空 SSE，第二轮恢复真实 API，临时把重试上限设为 1。确认通知为空回复、发生一次自动重试、最终消息记录为 1 次，滑动分支包含空字符串，JSONL 同步保存。

- [ ] **Step 3: 刷新验证持久化**

刷新并重新打开同一聊天，从消息右上角“…”打开“查看自动重试记录”，核对次数、原因、Token 和时间与刷新前一致；恢复测试前设置，清理诊断和临时响应替换。

- [ ] **Step 4: 发布 1.2.0**

更新 `manifest.json` 和 `package.json`，运行 `npm run check && npm test && git diff --check`，同步运行清单，提交全部改动并 `git push origin main`。核对本地、`origin/main`、远程哈希一致，工作区干净，Docker 保持运行。

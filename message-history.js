import { callGenericPopup, POPUP_TYPE } from '../../../../scripts/popup.js';
import { getRetryHistory } from './retry-history.js';

function reasonText(record) {
    if (record.reason === 'empty') return '空回复';
    if (record.reason === 'keyword') return `命中关键词“${record.matchedKeyword || '未知'}”`;
    if (record.reason === 'short') return '短回复';
    return '自动重试';
}

function timeText(value) {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString() : '时间未知';
}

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

export async function showRetryHistory(message) {
    const history = getRetryHistory(message);
    const container = document.createElement('div');
    container.className = 'auto-regenerate-history-popup';

    const summary = document.createElement('h4');
    summary.textContent = `本消息共自动重试 ${history.length} 次`;
    container.append(summary);

    if (!history.length) {
        const empty = document.createElement('p');
        empty.textContent = '本消息没有自动重试记录。';
        container.append(empty);
    } else {
        const list = document.createElement('ol');
        list.className = 'auto-regenerate-history-list';
        history.forEach((record, index) => {
            const item = document.createElement('li');
            const reason = document.createElement('div');
            reason.className = 'auto-regenerate-history-reason';
            reason.textContent = `第 ${record.attempt ?? index + 1} 次：${reasonText(record)}`;
            const detail = document.createElement('small');
            const tokens = Number.isFinite(record.tokenCount) ? `${record.tokenCount} tokens` : 'Token 数未知';
            detail.textContent = `${tokens} · ${timeText(record.at)}`;
            item.append(reason, detail);
            list.append(item);
        });
        container.append(list);
        const hint = document.createElement('p');
        hint.className = 'auto-regenerate-history-hint';
        hint.textContent = '被拒绝的回复（包括空回复）保留在本消息的滑动分支中。';
        container.append(hint);
    }

    await callGenericPopup(container, POPUP_TYPE.DISPLAY, '', { wide: true, okButton: '关闭' });
}

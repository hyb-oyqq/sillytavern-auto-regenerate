import { extension_settings, getContext, renderExtensionTemplateAsync } from '../../../extensions.js';
import { event_types, eventSource, saveChatConditional, saveSettingsDebounced } from '../../../../script.js';
import { createRetryController } from './retry-controller.js';
import { ensureRetryHistoryButtons, showRetryHistory } from './message-history.js';
import { normalizeSettings } from './retry-policy.js';
import { registerGenerationEvents } from './generation-events.js';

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
    document.getElementById('auto_regenerate_keyword_min_tokens').value = settings.keywordMinTokens;
    document.getElementById('auto_regenerate_keywords').value = settings.keywords.join('\n');
    document.getElementById('auto_regenerate_max_retries').value = settings.maxRetries;
}

function bindControls(controller) {
    const enabled = document.getElementById('auto_regenerate_enabled');
    const minTokens = document.getElementById('auto_regenerate_min_tokens');
    const keywordMinTokens = document.getElementById('auto_regenerate_keyword_min_tokens');
    const keywords = document.getElementById('auto_regenerate_keywords');
    const maxRetries = document.getElementById('auto_regenerate_max_retries');
    enabled.addEventListener('change', () => {
        readSettings().enabled = enabled.checked;
        saveSettingsDebounced();
        controller.onSettingsChanged();
    });
    for (const [element, key] of [
        [minTokens, 'minTokens'], [keywordMinTokens, 'keywordMinTokens'], [maxRetries, 'maxRetries'],
    ]) {
        element.addEventListener('change', () => {
            const settings = readSettings();
            settings[key] = normalizeSettings({ ...settings, [key]: element.value })[key];
            saveSettingsDebounced();
            syncControls();
            controller.onSettingsChanged();
        });
    }
    keywords.addEventListener('change', () => {
        const settings = readSettings();
        settings.keywords = normalizeSettings({ ...settings, keywords: keywords.value.split(/\r?\n/) }).keywords;
        saveSettingsDebounced();
        syncControls();
        controller.onSettingsChanged();
    });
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
            persist: saveChatConditional,
        });
        registerGenerationEvents(eventSource, event_types, {
            onStarted: controller.onGenerationStarted,
            onEnded: controller.onGenerationEnded,
        });
        eventSource.on(event_types.GENERATION_STOPPED, () => controller.cancel('stopped'));
        eventSource.on(event_types.CHAT_CHANGED, () => {
            controller.cancel('chat-changed');
            ensureRetryHistoryButtons(getContext().chat);
        });
        eventSource.on(event_types.MESSAGE_SWIPED, () => controller.cancel('swiped'));
        eventSource.on(event_types.MESSAGE_EDITED, controller.onMessageEdited);
        eventSource.on(event_types.MESSAGE_DELETED, controller.onMessageDeleted);
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, messageId => {
            ensureRetryHistoryButtons(getContext().chat, messageId);
        });
        document.addEventListener('click', event => {
            const button = event.target.closest('.auto-regenerate-history');
            if (!button) return;
            const messageId = Number(button.closest('.mes')?.getAttribute('mesid'));
            const message = getContext().chat[messageId];
            if (!message) return;
            void showRetryHistory(message).catch(error => {
                console.error('[AutoRegenerate] Failed to show retry history', error);
                globalThis.toastr?.error?.(`无法显示重试记录：${error?.message || error}`);
            });
        });

        const html = await renderExtensionTemplateAsync(extensionFolder(), 'settings');
        const mount = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!mount) throw new Error('找不到扩展设置挂载点');
        mount.insertAdjacentHTML('beforeend', html);
        syncControls();
        bindControls(controller);
        ensureRetryHistoryButtons(getContext().chat);
        renderStatus(controller.getState());
        console.log('[AutoRegenerate] ready');
    } catch (error) {
        console.error('[AutoRegenerate] initialization failed', error);
        globalThis.toastr?.error?.(`短回复自动重试加载失败：${error?.message || error}`);
    }
});

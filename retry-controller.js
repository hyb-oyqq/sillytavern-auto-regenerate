import { evaluateMessage, normalizeSettings } from './retry-policy.js';
import { appendRetryHistory, setRetryHistory } from './retry-history.js';

const TRACKED_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue']);

export function createRetryController({ getContext, getSettings, countTokens, generate,
    notify = {}, logger = console, onStatus = () => {}, persist = async () => {} }) {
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

    function restoreRegenerateHistory(current, message) {
        const previous = current.origin?.message;
        if (!previous || previous === message || current.historyRestored) return;
        current.historyRestored = true;

        const previousSwipes = Array.isArray(previous.swipes) ? structuredClone(previous.swipes) : [previous.mes];
        if (!previousSwipes.length) return;
        const generatedSwipes = Array.isArray(message.swipes) ? structuredClone(message.swipes) : [message.mes];
        const generatedSwipeId = Number.isInteger(message.swipe_id)
            ? message.swipe_id
            : Math.max(0, generatedSwipes.length - 1);
        const previousInfo = previousSwipes.map((_, index) => structuredClone(
            previous.swipe_info?.[index] ?? { send_date: previous.send_date, extra: previous.extra ?? {} },
        ));
        const generatedInfo = generatedSwipes.map((_, index) => structuredClone(
            message.swipe_info?.[index] ?? { send_date: message.send_date, extra: message.extra ?? {} },
        ));

        message.swipes = [...previousSwipes, ...generatedSwipes];
        message.swipe_info = [...previousInfo, ...generatedInfo];
        message.swipe_id = previousSwipes.length + generatedSwipeId;
    }

    function generationFailed(error, marker) {
        const ownsState = pending === marker || session === marker.owner || session?.origin === marker;
        if (!ownsState) return;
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
            history: automatic ? candidate.history : [],
            checking: false, historyRestored: false, message: null, targetIndex: -1, text: '',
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
        if (current.origin) setRetryHistory(message, current.history);
        restoreRegenerateHistory(current, message);
        if (current.origin) await persist();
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
        marker.history = appendRetryHistory(message, result, marker.retries);
        pending = marker;
        publish('retrying', marker.retries, result.tokenCount);
        const reason = result.reason === 'empty'
            ? '空回复'
            : result.reason === 'keyword'
                ? `命中关键词“${result.matchedKeyword}”，回复仅 ${result.tokenCount} tokens`
                : `回复仅 ${result.tokenCount} tokens`;
        notify.info?.(`${reason}，正在自动重新生成（${marker.retries}/${settings.maxRetries}）`);
        // GENERATION_ENDED fires before native Generate clears its global streaming processor.
        // Starting regenerate earlier lets that old cleanup null out the new processor instead.
        try {
            while (getContext().streamingProcessor) {
                if (pending !== marker || !isCurrent(current)) return;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            await new Promise(resolve => setTimeout(resolve, 0));
        } catch (error) {
            generationFailed(error, marker);
            return;
        }
        if (pending !== marker || !isCurrent(current)) return;
        try {
            Promise.resolve(generate('regenerate')).catch(error => generationFailed(error, marker));
        } catch (error) {
            generationFailed(error, marker);
        }
    }

    function onMessageEdited(index) {
        if (session?.targetIndex === Number(index) || pending?.index === Number(index)) cancel('edited');
    }

    function onMessageDeleted() {
        // SillyTavern removes the previous reply as part of every native regenerate.
        // That internal deletion must not cancel the replacement generation session.
        if (session?.type === 'regenerate') return;
        cancel('deleted');
    }

    function onSettingsChanged() {
        if (!normalizeSettings(getSettings()).enabled) cancel('disabled');
    }

    return {
        onGenerationStarted, onGenerationEnded, cancel, onMessageEdited, onMessageDeleted, onSettingsChanged,
        getState: () => ({ ...state }),
    };
}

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

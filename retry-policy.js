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
            return {
                status: 'error', reason: 'tokenizer', text, tokenCount: null,
                error: new Error(`Invalid token count: ${tokenCount}`),
            };
        }
        return tokenCount < normalized.minTokens
            ? { status: 'retry', reason: 'short', text, tokenCount }
            : { status: 'pass', reason: 'long-enough', text, tokenCount };
    } catch (error) {
        return { status: 'error', reason: 'tokenizer', text, tokenCount: null, error };
    }
}

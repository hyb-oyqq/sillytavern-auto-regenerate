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

function integerInRange(value, fallback, min, max) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(numeric)));
}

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

export async function evaluateMessage(message, settings, countTokens) {
    const normalized = normalizeSettings(settings);
    const text = typeof message?.mes === 'string' ? message.mes : '';
    if (!text.trim()) return { status: 'retry', reason: 'empty', text, tokenCount: 0 };
    const keywordRuleEnabled = normalized.keywordMinTokens > 0 && normalized.keywords.length > 0;
    if (normalized.minTokens === 0 && !keywordRuleEnabled) {
        return { status: 'pass', reason: 'threshold-disabled', tokenCount: null };
    }
    try {
        const tokenCount = await countTokens(text, 0);
        if (!Number.isFinite(tokenCount) || tokenCount < 0) {
            return {
                status: 'error', reason: 'tokenizer', text, tokenCount: null,
                error: new Error(`Invalid token count: ${tokenCount}`),
            };
        }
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
    } catch (error) {
        return { status: 'error', reason: 'tokenizer', text, tokenCount: null, error };
    }
}

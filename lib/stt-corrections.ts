import { kvGet, kvSet, registerKvMigration } from './kv-db';

export type CorrectionRule = { find: string; replacement: string; regex: boolean; enabled: boolean };
const key = 'ai_phone_stt_corrections_v1';
registerKvMigration(key);

export function readCorrections(): CorrectionRule[] {
    try {
        const parsed = JSON.parse(kvGet(key) || '[]');
        return Array.isArray(parsed) ? parsed.filter(r => r && typeof r.find === 'string' && typeof r.replacement === 'string' && typeof r.regex === 'boolean' && typeof r.enabled === 'boolean') : [];
    } catch { return []; }
}

export function correctionError(rule: CorrectionRule) {
    if (!rule.find.trim()) return '请填写识别原文';
    if (rule.regex) {
        try { new RegExp(rule.find, 'gu'); } catch { return '正则表达式无效'; }
    }
    return '';
}

export function saveCorrections(rules: CorrectionRule[]) {
    if (rules.some(correctionError)) throw new Error('请先修正规则');
    kvSet(key, JSON.stringify(rules));
}

/** Called once, where an ASR result becomes final. Never process the composed user draft. */
export function correctRecognition(text: string, rules = readCorrections()) {
    let result = text.trim();
    for (const rule of rules) {
        if (!result) break;
        if (!rule.enabled || correctionError(rule)) continue;
        const next = rule.regex
            ? result.replace(new RegExp(rule.find, 'gu'), rule.replacement)
            : result.split(rule.find).join(rule.replacement);
        if (next.length <= Math.max(16384, text.length * 4)) result = next;
    }
    return result.trim();
}

import { kvGet, kvSet, registerKvMigration } from './kv-db';

export type CorrectionRule = { find: string; replacement: string; regex: boolean; enabled: boolean; groupId?: string };
export type CorrectionGroup = { id: string; name: string; enabled: boolean };
export type CorrectionTable = { groups: CorrectionGroup[]; rules: CorrectionRule[] };
const key = 'ai_phone_stt_corrections_v1';
const defaultGroup = () => ({ id: 'default', name: '默认分组', enabled: true });
registerKvMigration(key);

function validRule(r: unknown): r is CorrectionRule {
    if (!r || typeof r !== 'object') return false;
    const v = r as CorrectionRule;
    return typeof v.find === 'string' && typeof v.replacement === 'string' && typeof v.regex === 'boolean' && typeof v.enabled === 'boolean';
}

export function readCorrectionTable(): CorrectionTable {
    try {
        const parsed = JSON.parse(kvGet(key) || '[]');
        const groups: CorrectionGroup[] = Array.isArray(parsed?.groups)
            ? parsed.groups.filter((g: CorrectionGroup) => g && typeof g.id === 'string' && typeof g.name === 'string' && typeof g.enabled === 'boolean') : [];
        const unique = groups.filter((g, i) => groups.findIndex(item => item.id === g.id) === i);
        if (!unique.some(g => g.id === 'default')) unique.unshift(defaultGroup());
        const source = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.rules) ? parsed.rules : [];
        const rules = source.filter(validRule).map((rule: CorrectionRule) => ({ ...rule, groupId: unique.some(g => g.id === rule.groupId) ? rule.groupId : 'default' }));
        return { groups: unique, rules };
    } catch { return { groups: [defaultGroup()], rules: [] }; }
}

export function readCorrections(): CorrectionRule[] {
    const table = readCorrectionTable();
    return table.rules.filter(rule => table.groups.some(group => group.id === rule.groupId && group.enabled));
}

export function correctionError(rule: CorrectionRule) {
    if (!rule.find.trim()) return '请填写识别原文';
    if (rule.regex) {
        try { new RegExp(rule.find, 'gu'); } catch { return '正则表达式无效'; }
    }
    return '';
}

export function saveCorrectionTable(table: CorrectionTable) {
    if (table.rules.some(correctionError)) throw new Error('请先修正规则');
    if (table.groups.some(group => !group.name.trim())) throw new Error('请填写分组名称');
    kvSet(key, JSON.stringify(table));
}

export function saveCorrections(rules: CorrectionRule[]) {
    const table = readCorrectionTable();
    saveCorrectionTable({ ...table, rules: rules.map(rule => ({ ...rule, groupId: table.groups.some(group => group.id === rule.groupId) ? rule.groupId : 'default' })) });
}

/** Slash-separated alternatives in plain rules are literal and matched in one pass. */
function replacePlainAlternatives(text: string, find: string, replacement: string) {
    if (!find.includes('/')) return text.split(find).join(replacement);
    const alternatives = [...new Set(find.split('/').map(part => part.trim()).filter(Boolean))];
    if (!alternatives.length) return text;
    const pattern = alternatives.sort((a, b) => b.length - a.length)
        .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    return text.replace(new RegExp(pattern, 'gu'), () => replacement);
}

/** Called once, where an ASR result becomes final. Never process the composed user draft. */
export function correctRecognition(text: string, rules = readCorrections()) {
    let result = text.trim();
    for (const rule of rules) {
        if (!result) break;
        if (!rule.enabled || correctionError(rule)) continue;
        const next = rule.regex
            ? result.replace(new RegExp(rule.find, 'gu'), rule.replacement)
            : replacePlainAlternatives(result, rule.find, rule.replacement);
        if (next.length <= Math.max(16384, text.length * 4)) result = next;
    }
    return result.trim();
}

import { kvGet, kvSet, registerKvMigration } from './kv-db';
import { loadCharacters } from './character-storage';
import { loadChatContacts, loadChatSessions } from './chat-storage';
import { correctTranscript } from './call-conversation';
import { loadBindingConfig } from './settings-storage';
import type { CallLanguages } from './call-languages';
const KEY = 'float-call-preferences-v1';
registerKvMigration(KEY);
export type CallPreferences = {
    pauseMs: number; enhance: boolean; proactive: boolean; subtitles: boolean;
    streaming: boolean; api: string; model: string; languages: CallLanguages;
};
export const defaultCallPreferences: CallPreferences = {
    pauseMs: 2000, enhance: true, proactive: true, subtitles: true,
    streaming: true, api: 'character', model: '', languages: { input: 'zh', output: 'default' },
};
export function loadCallPreferences(): CallPreferences {
    let raw: Partial<CallPreferences> = {};
    try { raw = JSON.parse(kvGet(KEY) || '{}') || {}; } catch { /* Keep defaults for invalid saved data. */ }
    return { ...defaultCallPreferences, ...raw, pauseMs: Math.max(600, Math.min(5000, Number(raw?.pauseMs) || 2000)), languages: { ...defaultCallPreferences.languages, ...raw?.languages } };
}
export function saveCallPreferences(p: CallPreferences) { kvSet(KEY,JSON.stringify(p)); }
export function callApiOverride(p: CallPreferences) {
    return { apiConfigId: p.api === 'global' ? loadBindingConfig().globalDefaults.apiConfigId : p.api === 'character' ? undefined : p.api, callModel: p.model.trim() || undefined };
}
export function prepareCallTranscript(text: string, active: string[], enhance = true, chatAccountId?: string) {
    const contacts = loadChatContacts(), sessions = loadChatSessions();
    const chars = loadCharacters();
    const ids = active.map(id => contacts.find(c=>c.id === id)?.characterId || id);
    const roster = chars.map(c => {
        const cc = contacts.filter(contact=>contact.characterId === c.id);
        return { id:c.id, name:c.name, aliases: [ ...cc.map(contact=>contact.nickname || ''), ...sessions.filter(s=>!s.isGroup && (s.chatAccountId || undefined) === chatAccountId && (s.characterId === c.id || cc.some(contact=>contact.id === s.contactId))).map(s=>s.alias || '') ] };
    });
    return correctTranscript(text, enhance ? roster : [], ids);
}

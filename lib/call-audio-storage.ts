import { hydrateKvDb, kvGet, kvSet, registerKvMigration } from "./kv-db";
import { deleteMediaRef, storeMediaBlob } from "./media-cache-storage";
import { getActiveCall } from "./call-session-store";

const INDEX_KEY = "ai_phone_call_audio_index_v1";
const CALLS_KEY = "ai_phone_call_replay_calls_v1";
export const CALL_REPLAY_UPDATED = "call-replay-updated";
export const CALL_AUDIO_RETENTION_DAYS = 30;
export type CallReplayRecord = {
    id: string; sessionId: string; characterId: string; title: string;
    kind: "voice" | "video"; createdAt: number; endedAt?: number; favorite?: boolean;
};
export type CallAudioEntry = {
    ref: string; createdAt: number; sessionId?: string; characterId?: string;
    callId?: string; text?: string; speaker?: string; messageId?: string; favorite?: boolean;
};
registerKvMigration(INDEX_KEY);
registerKvMigration(CALLS_KEY);
function read<T>(key: string): T[] {
    try { const data: unknown = JSON.parse(kvGet(key) || "[]"); return Array.isArray(data) ? data.filter(item => item && typeof item === "object") as T[] : []; }
    catch { return []; }
}
export function loadCallAudioIndex(): CallAudioEntry[] {
    return read<CallAudioEntry>(INDEX_KEY).filter(item => typeof item.ref === "string" && Number.isFinite(item.createdAt));
}
export function loadCallReplayRecords(): CallReplayRecord[] {
    return read<CallReplayRecord>(CALLS_KEY).filter(item => typeof item.id === "string" && Number.isFinite(item.createdAt));
}
function notify() {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(CALL_REPLAY_UPDATED));
}
function saveIndex(entries: CallAudioEntry[]) { kvSet(INDEX_KEY, JSON.stringify(entries)); notify(); }
function saveCalls(calls: CallReplayRecord[]) { kvSet(CALLS_KEY, JSON.stringify(calls)); notify(); }
export function startCallReplay(record: CallReplayRecord) {
    saveCalls([record, ...loadCallReplayRecords().filter(item => item.id !== record.id)]);
}
export function finishCallReplay(id: string) {
    saveCalls(loadCallReplayRecords().map(item => item.id === id ? { ...item, endedAt: Date.now() } : item));
}
export function setCallReplayFavorite(id: string, favorite: boolean) {
    saveCalls(loadCallReplayRecords().map(item => item.id === id ? { ...item, favorite } : item));
}
export function setCallAudioFavorite(ref: string, favorite: boolean) {
    saveIndex(loadCallAudioIndex().map(item => item.ref === ref ? { ...item, favorite } : item));
}
export function isCallReplayAudioProtected(ref: string): boolean {
    const entry = loadCallAudioIndex().find(item => item.ref === ref);
    if (!entry) return false;
    const call = loadCallReplayRecords().find(item => item.id === entry.callId);
    return !!entry.favorite || !!call?.favorite || (!!entry.callId && getActiveCall()?.callId === entry.callId) ||
        (call?.endedAt || call?.createdAt || entry.createdAt) > Date.now() - CALL_AUDIO_RETENTION_DAYS * 86400000;
}
export function isCallAudioRef(value: unknown): boolean {
    return typeof value === "string" && loadCallAudioIndex().some(entry => entry.ref === value);
}
/** Only synthesized character speech is accepted by callers. No microphone recordings. */
export async function persistCallAudio(
    blob: Blob,
    meta: { sessionId?: string; characterId?: string; callId?: string; text?: string; speaker?: string; messageId?: string } = {},
): Promise<string | null> {
    if (!blob?.size) return null;
    const active = getActiveCall();
    const callId = meta.callId || (active && active.sessionId === meta.sessionId ? active.callId : undefined);
    let ref: string | undefined;
    try {
        ref = await storeMediaBlob(blob, blob.type || "audio/mpeg", "audio");
        if (callId && meta.speaker) saveCalls(loadCallReplayRecords().map(call => call.id === callId && call.title === "通话" ? { ...call, title: meta.speaker! } : call));
        saveIndex([...loadCallAudioIndex(), { ...meta, callId, ref, createdAt: Date.now() }]);
        return ref;
    } catch {
        if (ref) await deleteMediaRef(ref).catch(() => {});
        return null;
    }
}
export async function releaseCallAudioRef(ref: unknown): Promise<void> {
    if (typeof ref !== "string") return;
    const index = loadCallAudioIndex();
    // Favorites are independent of the lifetime of their source chat message.
    const calls = loadCallReplayRecords();
    const entry = index.find(item => item.ref === ref);
    if (!entry || entry.callId || entry.favorite || calls.some(call => call.id === entry.callId && call.favorite)) return;
    saveIndex(loadCallAudioIndex().filter(item => item.ref !== ref));
    await deleteMediaRef(ref);
}
let pruning: Promise<number> | null = null;
/** Recheck favorites for every deletion. Failed media deletion remains indexed for retry. */
export function pruneCallAudio(now = Date.now()): Promise<number> {
    if (pruning) return pruning;
    pruning = (async () => {
        await hydrateKvDb();
        const cutoff = now - CALL_AUDIO_RETENTION_DAYS * 86400000;
        let count = 0;
        for (const candidate of loadCallAudioIndex()) {
            const entry = loadCallAudioIndex().find(item => item.ref === candidate.ref);
            const call = loadCallReplayRecords().find(item => item.id === entry?.callId);
            if (!entry || entry.favorite || call?.favorite || (!!entry.callId && getActiveCall()?.callId === entry.callId)) continue;
            if ((call?.endedAt || call?.createdAt || entry.createdAt) > cutoff) continue;
            if (isCallReplayAudioProtected(entry.ref)) continue;
            try {
                await deleteMediaRef(entry.ref);
                saveIndex(loadCallAudioIndex().filter(item => item.ref !== entry.ref));
                count++;
            } catch { /* Retry next time. */ }
        }
        const remaining = loadCallAudioIndex();
        const activeId = getActiveCall()?.callId;
        const calls = loadCallReplayRecords();
        const keep = calls.filter(call => call.favorite || call.id === activeId ||
            (call.endedAt || call.createdAt) > cutoff || remaining.some(entry => entry.callId === call.id));
        if (keep.length !== calls.length) saveCalls(keep);
        return count;
    })().finally(() => { pruning = null; });
    return pruning;
}
/** Backfill existing archives without synthesizing speech or copying microphone audio. */
export async function migrateCallReplayHistory(): Promise<void> {
    const { hydrateChatStorage, loadChatSessions, loadChatMessages } = await import("./chat-storage");
    await hydrateKvDb();
    await hydrateChatStorage();
    const calls = loadCallReplayRecords();
    const index = loadCallAudioIndex();
    let changed = false;
    for (const session of loadChatSessions()) {
        let current: CallReplayRecord | undefined;
        for (const message of loadChatMessages(session.id)) {
            if (/^\[.*发起了(?:群)?(?:语音|视频)通话\]$/.test(message.content) || message.mediaData?.callStartMarker) {
                const id = `legacy-${message.id}`;
                current = calls.find(call => call.id === id);
                if (!current) {
                    current = { id, sessionId: session.id, characterId: session.contactId,
                        title: session.groupName || session.alias || "历史通话", kind: message.content.includes("视频") ? "video" : "voice",
                        createdAt: Date.parse(message.createdAt) || Date.now() };
                }
            }
            const entry = index.find(item => item.ref === message.mediaData?.callAudioRef);
            if (entry && !entry.callId && message.role === "assistant") {
                if (!current) current = { id: `legacy-${message.id}`, sessionId: session.id, characterId: session.contactId,
                    title: "历史通话", kind: "voice", createdAt: entry.createdAt };
                if (!calls.some(call => call.id === current!.id)) calls.push(current);
                Object.assign(entry, { callId: current.id, text: message.content, speaker: message.senderName || session.alias || session.groupName, messageId: message.id });
                changed = true;
            }
            if (current && (/^\[.*(?:挂断了|拒绝了|取消了|通话已结束).*\]/.test(message.content) || message.mediaData?.callEndMarker)) {
                if (!current.endedAt) current.endedAt = Date.parse(message.createdAt) || current.createdAt;
                current = undefined;
            }
        }
    }
    if (changed) { saveCalls(calls); saveIndex(index); }
}

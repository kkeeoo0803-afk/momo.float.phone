"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Headphones, Play, Square, Star } from "lucide-react";
import { loadCharacters } from "@/lib/character-storage";
import { loadChatMessages, loadChatSessions } from "@/lib/chat-storage";
import { getActiveCall } from "@/lib/call-session-store";
import { loadMediaBlob } from "@/lib/media-cache-storage";
import { CALL_REPLAY_UPDATED, loadCallAudioIndex, loadCallReplayRecords, migrateCallReplayHistory,
    pruneCallAudio, setCallAudioFavorite, setCallReplayFavorite, type CallAudioEntry, type CallReplayRecord } from "@/lib/call-audio-storage";
import styles from "./call-replay-app.module.css";

function date(time: number) { return new Date(time).toLocaleString("zh-CN", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
function duration(call: CallReplayRecord) {
    if (!call.endedAt) return getActiveCall()?.callId === call.id ? "通话中" : "结束时间未记录";
    const seconds = Math.max(0, Math.floor((call.endedAt - call.createdAt) / 1000));
    return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function CallReplayApp({ onClose }: { onClose: () => void }) {
    const [calls, setCalls] = useState<CallReplayRecord[]>([]);
    const [clips, setClips] = useState<CallAudioEntry[]>([]);
    const [selected, setSelected] = useState<string | null>(null);
    const [favorites, setFavorites] = useState(false);
    const [query, setQuery] = useState("");
    const [playing, setPlaying] = useState<string | null>(null);
    const [notice, setNotice] = useState("");
    const [ready, setReady] = useState(false);
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const urlRef = useRef<string | null>(null);
    const generation = useRef(0);
    const finishRef = useRef<(() => void) | null>(null);
    const [utterances, setUtterances] = useState<{ id: string; text: string; createdAt: number }[]>([]);
    const refresh = useCallback(() => {
        setCalls(loadCallReplayRecords().sort((a, b) => b.createdAt - a.createdAt));
        setClips(loadCallAudioIndex().sort((a, b) => a.createdAt - b.createdAt));
    }, []);
    const stop = useCallback(() => {
        generation.current++;
        const audio = audioRef.current;
        if (audio) { audio.pause(); audio.onended = null; audio.onerror = null; audio.removeAttribute("src"); audio.load(); }
        audioRef.current = null;
        if (urlRef.current) URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
        finishRef.current?.(); finishRef.current = null;
        setPlaying(null);
    }, []);
    useEffect(() => {
        let disposed = false;
        window.addEventListener(CALL_REPLAY_UPDATED, refresh);
        void migrateCallReplayHistory().then(() => pruneCallAudio()).then(() => {
            if (!disposed) { refresh(); setReady(true); }
        }).catch(() => { if (!disposed) { refresh(); setReady(true); setNotice("部分历史记录未能读取，请稍后重新打开"); } });
        return () => { disposed = true; window.removeEventListener(CALL_REPLAY_UPDATED, refresh); stop(); };
    }, [refresh, stop]);
    async function play(entries: CallAudioEntry[]) {
        stop();
        if (getActiveCall()) { setNotice("请先结束当前通话，再播放通话记录"); return; }
        const token = generation.current;
        setNotice("");
        for (const entry of entries) {
            if (token !== generation.current) break;
            setPlaying(entry.ref);
            try {
                const stored = await loadMediaBlob(entry.ref);
                if (token !== generation.current) break;
                if (!stored) { setNotice("部分历史语音已被清理，无法恢复当时的原声"); continue; }
                const url = URL.createObjectURL(stored.blob);
                urlRef.current = url;
                const audio = new Audio(url);
                audioRef.current = audio;
                await new Promise<void>((resolve, reject) => {
                    finishRef.current = resolve;
                    audio.onended = () => resolve();
                    audio.onerror = () => reject(new Error("无法播放该音频"));
                    void audio.play().catch(reject);
                });
                audio.onended = null; audio.onerror = null;
                if (urlRef.current === url) { URL.revokeObjectURL(url); urlRef.current = null; }
                if (audioRef.current === audio) audioRef.current = null;
                finishRef.current = null;
            } catch {
                if (token === generation.current) { stop(); setNotice("播放失败，请重试。连续播放已暂停"); }
                return;
            }
        }
        if (token === generation.current) stop();
    }
    const characters = loadCharacters();
    const sessions = loadChatSessions();
    function title(call: CallReplayRecord) {
        const session = sessions.find(item => item.id === call.sessionId);
        const character = characters.find(item => item.id === call.characterId || item.id === session?.contactId);
        return session?.alias || (session?.isGroup ? session.groupName : character?.name) || call.title;
    }
    const active = calls.find(call => call.id === selected);
    const activeClips = clips.filter(clip => clip.callId === selected);
    const visibleClips = favorites && active && !active.favorite ? activeClips.filter(clip => clip.favorite) : activeClips;
    useEffect(() => {
        const update = () => {
            if (!active || (favorites && !active.favorite)) { setUtterances([]); return; }
            const end = active.endedAt ?? (getActiveCall()?.callId === active.id ? Date.now() : undefined);
            if (!end) { setUtterances([]); return; }
            setUtterances(loadChatMessages(active.sessionId).flatMap(message => {
                if (message.origin !== "call" || message.role !== "user" || !message.content.trim()) return [];
                const createdAt = Date.parse(message.createdAt);
                return createdAt >= active.createdAt && createdAt <= end
                    ? [{ id: message.id, text: message.content, createdAt }] : [];
            }));
        };
        update();
        window.addEventListener("chat-messages-updated", update);
        return () => window.removeEventListener("chat-messages-updated", update);
    }, [active, favorites]);
    const timeline = [...visibleClips, ...utterances].sort((a, b) => a.createdAt - b.createdAt);
    function save(action: () => void) {
        try { action(); setNotice("已保存"); } catch { setNotice("保存失败，请检查本机存储空间后重试"); }
    }
    function back() { stop(); if (selected) setSelected(null); else onClose(); }
    return <section className={styles.app} aria-label="通话回放">
        <header className={styles.header}>
            <button type="button" onClick={back} aria-label={selected ? "返回通话列表" : "返回桌面"}><ArrowLeft size={21} /></button>
            <div><h1>{active ? title(active) : "通话回放"}</h1><p>{active ? date(active.createdAt) : "把想念留在声音里"}</p></div>
            <Headphones size={24} />
        </header>
        <div className={styles.body}>
            <p className={styles.policy}>仅保存角色原声，不保存你的录音。未收藏内容在 30 天后自动清理，收藏整次通话或单条语音可持续保留。关闭 App 期间到期的内容会在下次打开时清理。</p>
            {notice && <p className={styles.notice} role="status">{notice}</p>}
            {!active ? <>
                <div className={styles.tabs}><button type="button" aria-pressed={!favorites} onClick={() => setFavorites(false)}>全部通话</button><button type="button" aria-pressed={favorites} onClick={() => setFavorites(true)}>我的收藏</button></div>
                <input className={styles.search} value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索角色或通话字幕" aria-label="搜索通话" />
                {!ready && <p className={styles.empty}>正在读取通话记录…</p>}
                {ready && calls.filter(call => (!favorites || call.favorite || clips.some(clip => clip.callId === call.id && clip.favorite)) &&
                    (!query || title(call).includes(query) || clips.some(clip => clip.callId === call.id && clip.text?.includes(query)))).map(call => {
                    const count = clips.filter(clip => clip.callId === call.id).length;
                    return <article key={call.id} className={styles.card}>
                        <button className={styles.open} type="button" onClick={() => { stop(); setSelected(call.id); }}>
                            <span className={styles.callTitle}>{title(call)}</span><span>{date(call.createdAt)}</span>
                            <small>{call.kind === "video" ? "视频通话" : "语音通话"} · {duration(call)} · {count} 条语音</small>
                        </button>
                        <button type="button" className={styles.star} aria-label={call.favorite ? "取消收藏整次通话" : "收藏整次通话"} aria-pressed={!!call.favorite} onClick={() => save(() => setCallReplayFavorite(call.id, !call.favorite))}><Star size={20} fill={call.favorite ? "currentColor" : "none"} /></button>
                    </article>;
                })}
                {ready && !calls.some(call => (!favorites || call.favorite || clips.some(clip => clip.callId === call.id && clip.favorite)) && (!query || title(call).includes(query) || clips.some(clip => clip.callId === call.id && clip.text?.includes(query)))) && <p className={styles.empty}>{query ? "没有找到匹配的通话" : favorites ? "还没有收藏，点星星留下喜欢的声音" : "还没有通话回放，角色说过的话会自动保存在这里"}</p>}
            </> : <>
                <div className={styles.toolbar}>
                    <button type="button" disabled={!visibleClips.length} onClick={() => playing ? stop() : void play(visibleClips)}>{playing ? <Square size={15} /> : <Play size={15} />} {playing ? "停止播放" : "连续播放"}</button>
                    <button type="button" aria-pressed={!!active.favorite} onClick={() => save(() => setCallReplayFavorite(active.id, !active.favorite))}><Star size={16} fill={active.favorite ? "currentColor" : "none"} /> {active.favorite ? "已收藏整次" : "收藏整次"}</button>
                </div>
                <p className={styles.meta}>{duration(active)} · {visibleClips.length} 条语音{active.favorite ? " · 整次通话免清理" : ""}</p>
                {timeline.map((clip, index) => "id" in clip ? <article key={clip.id} className={styles.clip}>
                    <div className={styles.clipTop}><span>我 · {index + 1}</span></div>
                    <p>{clip.text}</p>
                    <div className={styles.clipBottom}><small>{date(clip.createdAt)}</small></div>
                </article> : <article key={clip.ref} className={styles.clip} data-playing={playing === clip.ref}>
                    <div className={styles.clipTop}><span>{clip.speaker || title(active)} · {index + 1}</span><button type="button" aria-label={clip.favorite ? "取消收藏这条语音" : "收藏这条语音"} aria-pressed={!!clip.favorite} onClick={() => save(() => setCallAudioFavorite(clip.ref, !clip.favorite))}><Star size={17} fill={clip.favorite ? "currentColor" : "none"} /></button></div>
                    <p>{clip.text || "这段历史语音未保存字幕"}</p>
                    <div className={styles.clipBottom}><small>{clip.favorite ? "已收藏 · 免清理" : active.favorite ? "随整次通话保留" : date(clip.createdAt)}</small><button type="button" aria-label={playing === clip.ref ? "停止播放" : "播放这条语音"} onClick={() => playing === clip.ref ? stop() : void play([clip])}>{playing === clip.ref ? <Square size={15} /> : <Play size={17} fill="currentColor" />}</button></div>
                </article>)}
                {!timeline.length && <p className={styles.empty}>这次通话没有可回放的角色语音。历史记录缺失的原声无法恢复。</p>}
            </>}
        </div>
    </section>;
}

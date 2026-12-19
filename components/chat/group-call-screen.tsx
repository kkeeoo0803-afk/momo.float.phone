"use client";
import { correctRecognition } from '@/lib/stt-corrections';
import { nextCallDelay } from '@/lib/call-response';
import { cleanCallControls } from '@/lib/speech-text';
import { routeSection, revealCallLines } from "@/lib/call-speech";

import { callReplyLines } from "@/lib/call-speech";
import { cleanCallDisplayText, stripActionsForSpeech } from "@/lib/speech-text";
import { listenForUtterance } from "@/lib/call-listener";
import { transcribeBoundRecordingDetail } from "@/lib/stt-cloud";
import { closingTurn, stripHangup, emotionLimiter } from "@/lib/call-conversation";
import { loadCallPreferences, saveCallPreferences, prepareCallTranscript, callApiOverride, type CallPreferences } from "@/lib/call-preferences";
import { callLanguageNote } from "@/lib/call-languages";
import { CallSettingsPanel } from "./call-settings-panel";
import { useCallSubtitles } from "./use-call-subtitles";
import { useState, useRef, useEffect, useCallback } from "react";
import { ChatSession, ChatMessage, loadChatSessions, loadChatContacts, loadChatMessages, pushChatMessage, updateChatMessage, getLatestCharacterStateValues, resolveChatUserAvatar } from "@/lib/chat-storage";
import { getStatusRegionConfig, isCustomStatusRegionActive } from "@/lib/chat-status-region";
import { generateGroupChatCompletion } from "@/lib/group-chat-engine";
import { callMicrophoneNote, CALL_OPENING_NOTE, CALL_MEMORY_NOTE, parseCallResponse, splitCallResponse } from "@/lib/call-response";
import { resolveUserIdentity } from "@/lib/settings-storage";
import { cancelFollowUp } from "@/lib/follow-up-service";
import { persistCallAudio } from "@/lib/call-audio-storage";
import { suspendBailoutsForCall } from "@/lib/push-bailout-client";
import { createSTTSession, type STTSession } from "@/lib/stt-service";
import { resolveVoiceConfig, synthesizeSpeech, playCallSpeech, combineCallAudio, playAudioBlob, playAudioBlobViaMediaElement, setCallAudioSessionActive } from "@/lib/tts-service";
import { isBinauralEnabled } from "@/lib/binaural";
import { takeRouteTag, type BinauralPlace, type CallNearHint } from "@/lib/binaural-rt";
import { isCallRecordingSupported } from "@/lib/stt-cloud";
import { useHoldToTalk } from "./use-hold-to-talk";
import { suspendKeepAliveForCall, resumeKeepAliveAfterCall } from "@/lib/use-weixin-bridge";
import { BilingualTextBlock } from "./message-bubble";
import { splitBilingualText } from "@/lib/bilingual-text";
import type { Character } from "@/lib/character-types";
import { useCallKeyboardOffsetStyle } from "./use-call-keyboard-offset";
import { isAndroidBrowser, isIOSDevice } from "./voice-input-platform";
import { CallVolumeControl } from "./call-volume-control";
import { startIncomingCallVibration } from "@/lib/call-vibration";
import { useCallScreenSounds } from "@/lib/chat-sound";
import { CallMiniWindow } from "./call-mini-window";
import { useShellCallOverlay } from "./use-shell-call-overlay";
import { CallAutoChatControl } from "./call-auto-chat-control";
import { useCallAutoChat } from "./use-call-auto-chat";
import { useCallReplyQueue } from "./use-call-reply-queue";
import { stopShellCallOverlay } from "@/lib/shell-call-overlay";

// ── Types ───────────────────────────────────────────

type CallState =
    | "CONNECTING"
    | "IDLE"
    | "USER_SPEAKING"
    | "PROCESSING"
    | "AI_SPEAKING"
    | "ENDED";

type SubtitleEntry = {
    id: string;
    role: "user" | "assistant";
    text: string;
    senderName?: string;
    senderCharacterId?: string;
};

function stripBilingualForSpeech(text: string): string {
    return text
        .split("\n")
        .map(line => splitBilingualText(line)?.original || line)
        .join("\n");
}

type GroupCallScreenProps = {
    type: "voice" | "video";
    session: ChatSession;
    characters: Character[];
    onEnd: () => void;
    initiator?: "user" | "character";
    initiatorName?: string; // 发起通话的角色名（initiator="character" 时使用）
    /** 通话是否处于缩小的悬浮窗状态：通话继续（识别/播放/计时不停），界面缩为小窗 */
    minimized?: boolean;
    /** 点击左上角返回键：请求缩小为悬浮窗（通话继续，不挂断） */
    onMinimize?: () => void;
    /** 点击悬浮窗：请求恢复为全屏通话界面 */
    onRestore?: () => void;
};

// ── Component ───────────────────────────────────────

export function GroupCallScreen({ type, session, characters, onEnd, initiator = "user", initiatorName, minimized = false, onMinimize, onRestore }: GroupCallScreenProps) {
    // 同 voice-call-screen：iOS 保留 Web Speech 免提 + Web Audio 播放；
    // 其余设备改按住说话 + 云端转写，播放走媒体元素。没配识别时回落旧行为。
    const remarkFor = (id: string, fallback: string) => {
        const contacts = loadChatContacts();
        const contact = contacts.find(c => c.characterId === id);
        return loadChatSessions().find(s => !s.isGroup && (s.chatAccountId || undefined) === (session.chatAccountId || undefined)
            && (s.characterId === id || s.contactId === contact?.id || s.contactId === id))?.alias?.trim()
            || (!session.chatAccountId ? contact?.nickname?.trim() : '') || fallback;
    };
    const iosDeviceRef = useRef(isIOSDevice());
    const iosDevice = iosDeviceRef.current;
    // 同 voice-call-screen：能录音就有「按住说话」，转写只使用已绑定的识别方案。
    const autoMic = useRef(!iosDevice && typeof AudioContext !== "undefined" && !!navigator.mediaDevices?.getUserMedia).current;
    const holdToTalkRef = useRef(false);
    const holdToTalk = holdToTalkRef.current;
    const androidTextInputOnlyRef = useRef(isAndroidBrowser() && !autoMic);
    const androidTextInputOnly = androidTextInputOnlyRef.current;
    const playCallAudio = useCallback(
        (blob: Blob, route?: BinauralPlace[] | null, near?: CallNearHint, spatialRoute?: import("@/lib/spatial-route").SpatialPoint[]) => {
            if (isBinauralEnabled()) return playAudioBlob(blob, { binaural: true, route, near, spatialRoute });
            return iosDevice ? playAudioBlob(blob) : playAudioBlobViaMediaElement(blob);
        },
        [iosDevice],
    );
    const keyboardOffsetStyle = useCallKeyboardOffsetStyle();
    const [callState, setCallState] = useState<CallState>("CONNECTING");
    const hasConnectedRef = useRef(false);
    const [callDuration, setCallDuration] = useState(0);
    const [subtitles, setSubtitles] = useState<SubtitleEntry[]>([]);
    const [interimText, setInterimText] = useState("");
    const [isMuted, setIsMuted] = useState(false);
    const microphoneMutedRef = useRef(isMuted);
    microphoneMutedRef.current = isMuted;
    const [inputMode, setInputMode] = useState<"voice" | "text">(() => androidTextInputOnly ? "text" : "voice");
    const [typedText, setTypedText] = useState("");
    // Track who is currently speaking (for video mode highlight)
    const [preferences,setPreferences] = useState(loadCallPreferences);
    const prefsRef=useRef(preferences); prefsRef.current=preferences;
    const [showSettings,setShowSettings]=useState(false);
    const [micError,setMicError]=useState("");
    const captureRef=useRef<AbortController|null>(null);
    const generationRef=useRef<AbortController|null>(null);
    const hangupRef=useRef<()=>void>(()=>{});
    const autoCount=useRef(0), turnNumber=useRef(0);
    const autoConfig=useRef({enabled:false,minSeconds:20,maxSeconds:60,maxTurns:0});
    const limitEmotions=useRef(emotionLimiter());
    const updatePreferences=(p:CallPreferences)=>{prefsRef.current=p;setPreferences(p);saveCallPreferences(p);};
    const [speakingCharId, setSpeakingCharId] = useState<string | null>(null);

    const sttRef = useRef<STTSession | null>(null);
    const audioAbortRef = useRef<(() => void) | null>(null);
    const timerRef = useRef<NodeJS.Timeout | null>(null);
    const callStartRef = useRef<number>(0);
    const stateRef = useRef<string>("CONNECTING");
    const interimTextRef = useRef<string>("");
    // 时长的 ref 快照：同步给原生浮窗时读，避免把每秒变化的 callDuration 塞进 effect 依赖
    const callDurationRef = useRef(0);
    // 自动搭话的通知口：runConversationTurn 定义在 useCallAutoChat 之前，
    // 用 ref 转发避开循环依赖
    const autoChatNotifyRef = useRef<{ userSpoke: () => void; assistantSpoke: (produced: boolean, delay?: number) => void } | null>(null);
    const subtitleScrollRef = useCallSubtitles(subtitles, true, minimized);
    const messagesRef = useRef<ChatMessage[]>([]);
    const userNameRef = useRef<string>("你");
    const userAvatarRef = useRef<string | null>(null);

    const isVideo = type === "video";
    const callTypeLabel = isVideo ? "视频通话" : "语音通话";

    // Pause WeChat keep-alive while the call holds the mic/audio; restore on exit.
    useEffect(() => {
        suspendKeepAliveForCall();
        return () => { resumeKeepAliveAfterCall(); };
    }, []);

    // ── Resolve per-participant video backgrounds from IndexedDB ──
    const [resolvedBgs, setResolvedBgs] = useState<Record<string, string>>({});
    useEffect(() => {
        const bgMap = session.groupVideoBackgrounds;
        if (!bgMap || Object.keys(bgMap).length === 0) { setResolvedBgs({}); return; }
        let cancelled = false;
        (async () => {
            const { getChatImageFromIndexedDB } = await import("@/lib/chat-asset-storage");
            const result: Record<string, string> = {};
            await Promise.all(Object.entries(bgMap).map(async ([key, val]) => {
                if (!val) return;
                if (val.startsWith("data:") || val.startsWith("http")) { result[key] = val; return; }
                const url = await getChatImageFromIndexedDB(val);
                if (url) result[key] = url;
            }));
            if (!cancelled) setResolvedBgs(result);
        })();
        return () => { cancelled = true; };
    }, [session.groupVideoBackgrounds]);

    // ── Resolve single voice background ──
    const [voiceBgResolved, setVoiceBgResolved] = useState<string | null>(null);
    useEffect(() => {
        if (!session.voiceBackground) { setVoiceBgResolved(null); return; }
        if (session.voiceBackground.startsWith("data:") || session.voiceBackground.startsWith("http")) {
            setVoiceBgResolved(session.voiceBackground); return;
        }
        import("@/lib/chat-asset-storage").then(({ getChatImageFromIndexedDB }) => {
            getChatImageFromIndexedDB(session.voiceBackground!).then(url => { if (url) setVoiceBgResolved(url); });
        });
    }, [session.voiceBackground]);

    // Keep refs in sync
    useEffect(() => { stateRef.current = callState; }, [callState]);
    useEffect(() => { callDurationRef.current = callDuration; }, [callDuration]);

    // 来电等待接听：循环振动（开关在聊天主页，iOS 网页不支持自动无效果）
    // + 来电/致电铃声与挂断音（角色专属提示音优先，其余在"全局聊天信息 → 提示音"）
    useCallScreenSounds({ initiator, callState, session });
    useEffect(() => {
        if (initiator !== "character" || callState !== "CONNECTING") return;
        const stop = startIncomingCallVibration();
        return stop;
    }, [initiator, callState]);
    useEffect(() => { interimTextRef.current = interimText; }, [interimText]);

    // Scroll subtitles to bottom


    // ── Call timer ───────────────────────────────────
    useEffect(() => {
        if (callState === "CONNECTING" || callState === "ENDED") return;
        if (!callStartRef.current) callStartRef.current = Date.now();
        timerRef.current = setInterval(() => {
            setCallDuration(Math.floor((Date.now() - callStartRef.current) / 1000));
        }, 1000);
        return () => { if (timerRef.current) clearInterval(timerRef.current); };
    }, [callState]);

    // ── Init ─────────────────────────────────────────
    useEffect(() => {
        cancelFollowUp(session.id);
        // 通话期间不打扰：撤掉已挂在服务端的离线预约（详见 voice-call-screen）
        void suspendBailoutsForCall(session.id);
        const ui = resolveUserIdentity(undefined, "group_chat");
        userNameRef.current = ui?.name || "你";
        userAvatarRef.current = resolveChatUserAvatar(session, ui?.avatarUrl) || null;
        messagesRef.current = loadChatMessages(session.id);

        const lastMsg = messagesRef.current[messagesRef.current.length - 1];
        const initRole = initiator === "character" ? "assistant" : "user";
        if (!lastMsg || !(lastMsg.content.includes(`发起了${callTypeLabel}`))) {
            const callMsg = `[我向群聊发起了${callTypeLabel}]`;
            const initCharId = initiator === "character" ? characters.find(c => c.name === initiatorName)?.id : undefined;
            const sysMsg = pushChatMessage({
                sessionId: session.id, role: initRole, content: callMsg,
                ...(initCharId ? { senderCharacterId: initCharId, senderName: initiatorName } : {}),
            });
            messagesRef.current = [...messagesRef.current, sysMsg];
        }

        let connectTimer: NodeJS.Timeout | undefined;
        if (initiator !== "character") {
            connectTimer = setTimeout(() => setCallState("IDLE"), 3000);
        }
        return () => {
            if (connectTimer) clearTimeout(connectTimer);
            if (timerRef.current) clearInterval(timerRef.current);
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        if (callState !== "CONNECTING" && !hasConnectedRef.current) {
            hasConnectedRef.current = true;
        }
    }, [callState]);

    const formatTime = (seconds: number) => {
        const m = Math.floor(seconds / 60);
        const s = seconds % 60;
        return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
    };

    const runTurnRef=useRef(runConversationTurnPlaceholder);
    function runConversationTurnPlaceholder(_text?:string, _hint?:string) { /* updated below before effects */ }
    const voiceReady=!minimized && !isMuted && inputMode==="voice";
    const listenTurn=callState==="IDLE" || callState==="USER_SPEAKING";
    useEffect(()=>{
        if(!autoMic || !voiceReady || !listenTurn || micError || document.hidden) return;
        const controller=new AbortController();captureRef.current=controller;
        const current=()=>!controller.signal.aborted && captureRef.current===controller && !document.hidden && (stateRef.current==="IDLE" || stateRef.current==="USER_SPEAKING");
        const timer=setTimeout(async()=>{
            while(current()) try {
                const language=prefsRef.current.languages.input;
                const blob=await listenForUtterance(controller.signal,()=>{},()=>{if(current()){stateRef.current="USER_SPEAKING";setCallState("USER_SPEAKING");}},prefsRef.current.pauseMs);
                if(!current())return;
                const result=await transcribeBoundRecordingDetail(blob,controller.signal,undefined,"group_chat",language);
                if(!current())return;
                const cleaned=prepareCallTranscript(result.text,characters.map(c=>c.id), prefsRef.current.enhance, session.chatAccountId);
                if(!cleaned && !result.voiceHint){stateRef.current="IDLE";setCallState("IDLE");continue;}
                void runTurnRef.current(cleaned,result.voiceHint);return;
            } catch(error) {
                if(!current())return;
                stateRef.current="IDLE";setCallState("IDLE");
                if(error instanceof Error && error.message==="未识别到文字")continue;
                setMicError(error instanceof Error ? error.message : "麦克风不可用");return;
            }
        },350);
        const hide=()=>{if(document.hidden)controller.abort();};
        document.addEventListener("visibilitychange",hide);
        return ()=>{clearTimeout(timer);controller.abort();document.removeEventListener("visibilitychange",hide);};
    },[autoMic,voiceReady,listenTurn,micError,characters]);

    const stateLabel = (): string => {
        switch (callState) {
            case "CONNECTING": return initiator === "character" ? "来电..." : "正在呼叫...";
            case "IDLE": return isMuted && !holdToTalk ? "已静音" : (holdToTalk && inputMode === "voice" ? "按住麦克风说话" : "通话中");
            case "USER_SPEAKING": return holdToTalk ? "松开转文字" : "正在聆听...";
            case "PROCESSING": return holdToTalk && holdInput.recState === "transcribing" ? "识别中..." : "对方正在思考...";
            case "AI_SPEAKING": return "对方正在说话...";
            case "ENDED": return "通话已结束";
        }
    };

    // ── Conversation turn ────────────────────────────
    const runConversationTurn = useCallback(async (userText?: string, voiceHint = "", opening = false) => {
        if(stateRef.current==="ENDED") return;
        if (generationRef.current) return;
        if(userText !== undefined) {
            userText=prepareCallTranscript(userText,characters.map(c=>c.id), prefsRef.current.enhance, session.chatAccountId);
            if(!userText && !voiceHint){stateRef.current="IDLE";setCallState("IDLE");return;}
            autoCount.current=0;
        }
        captureRef.current?.abort();
        const controller=new AbortController();generationRef.current=controller;
        const p=prefsRef.current; turnNumber.current++;
        const closing=closingTurn(userText,!userText && !voiceHint && autoConfig.current.maxTurns>0 && autoCount.current>=autoConfig.current.maxTurns,p.proactive);
        let shouldEnd=false;
        if (userText) {
            // 用户开口：自动搭话重新计数（上限按「你开口后」重新算）
            autoChatNotifyRef.current?.userSpoke();
            const userMsg = pushChatMessage({
                sessionId: session.id, role: "user", content: userText,
                // 标记来源为通话：折叠只收这类消息
                origin: "call",
            });
            messagesRef.current = [...messagesRef.current, userMsg];
            // 通知聊天室刷新（通话屏在聊天室之外，不广播就要等挂断才同步）
            window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: session.id } }));
            setSubtitles(prev => [...prev, { id: userMsg.id, role: "user", text: userText }]);
        }

        stateRef.current = "PROCESSING";
        setCallState("PROCESSING");
        setInterimText("");

        try {
            const prepared = new Map<string, Promise<Blob | null>>();
            const prefetch = (text: string, characterId: string) => {
                if (prepared.size >= 2 || /[\[\]【】<>（）()*|｜@\x60\\{}]/.test(text)) return;
                const config = resolveVoiceConfig(characterId);
                if (!config || config.provider === "Minimax" || isBinauralEnabled()) return;
                const key = characterId + "\n" + text.trim();
                if (prepared.has(key)) return;
                const task = synthesizeSpeech(text.trim(), config, { signal: controller.signal });
                // Attach rejection handling immediately while the previous clip plays.
                task.catch(() => {});
                prepared.set(key, task);
            };
            let queue = Promise.resolve();
            let failed: unknown;
            const published = new Map<number, string>();
            const deliver = async (r: {characterId: string; characterName: string; responseText: string}) => {
                if (stateRef.current === "ENDED" || controller.signal.aborted || generationRef.current !== controller) return;
                shouldEnd ||= closing.finish(splitCallResponse(r.responseText).text);

                const { parts, stateValues, freshStateValues, statusPanel, innerMonologue } = parseCallResponse(
                    stripHangup(r.responseText),
                    getLatestCharacterStateValues(r.characterId),
                );
                const textParts = parts.filter(p => !p.mediaType && p.content.trim());
                // @面前→左耳→右耳：指定这句的走位，字幕/TTS 里剔掉标记
                const routeTag = takeRouteTag(textParts.map(p => p.content).join("\n"));
                const displayText = cleanCallDisplayText(routeTag.text);
                const speechText = limitEmotions.current(stripActionsForSpeech(stripBilingualForSpeech(cleanCallControls(routeTag.text, isBinauralEnabled())), true), turnNumber.current);
                const voiceConfig = resolveVoiceConfig(r.characterId);

                if (!displayText && !(statusPanel || innerMonologue)) return;

                const aiMsg = pushChatMessage({
                    sessionId: session.id, role: "assistant",
                    content: displayText,
                    // 标记来源为通话：折叠只收这类消息
                    origin: "call",
                    statusPanel: statusPanel || undefined,
                    // 自定义状态栏渲染戳：不盖的话 custom 模式下 [状态栏] 原文按 markdown 渲染
                    statusRegionMode: statusPanel && isCustomStatusRegionActive(getStatusRegionConfig(session.id, false))
                        ? ("custom" as const)
                        : undefined,
                    innerMonologue: innerMonologue || undefined,
                    stateValues: stateValues.length > 0 ? stateValues : undefined,
                    freshStateValues,
                    senderCharacterId: r.characterId,
                    senderName: remarkFor(r.characterId, r.characterName),
                });
                messagesRef.current = [...messagesRef.current, aiMsg];
                window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: session.id } }));

                if (!displayText) return;
                const translations = displayText.split('\n').filter(line => splitBilingualText(line));
            let paragraph = 0;
                const showSubtitle = (text: string) => {
                    if (controller.signal.aborted || generationRef.current !== controller) return;
                    const id = paragraph++ === 0 ? aiMsg.id : aiMsg.id + "-" + paragraph;
                    setSubtitles(prev => [...prev, {
                        id, role: "assistant", text: cleanCallDisplayText(text),
                        senderName: remarkFor(r.characterId, r.characterName), senderCharacterId: r.characterId,
                    }]);
                };
                const current = () => !controller.signal.aborted && generationRef.current === controller;
                // TTS with this character's own voice config
                setCallState("AI_SPEAKING");
                setSpeakingCharId(r.characterId);
                if (!voiceConfig || !speechText.trim()) {
                    await revealCallLines(displayText, showSubtitle, current);
                } else {
                    try {
                        const playback = playCallSpeech(speechText, voiceConfig,
                            (blob, index, total) => playCallAudio(blob, routeSection(routeTag.route, index, total), routeTag.near, routeSection(routeTag.points, index, total)), {
                                signal: controller.signal,
                                naturalPauses: true,
                        onStart: text => showSubtitle(translations[paragraph] || (text === speechText ? displayText : text)),
                        prepared: text => prepared.get(r.characterId + "\n" + text.trim()),
                        streamAudio: p.streaming && !iosDevice && !isBinauralEnabled(),
                        enabled: () => stateRef.current !== "ENDED",
                            });
                        audioAbortRef.current = playback.abort;
                        const clips = await playback.promise;
                        if (audioAbortRef.current === playback.abort) audioAbortRef.current = null;
                        if (stateRef.current === "ENDED") return;
                        const audioBlob = await combineCallAudio(clips);
                        if (audioBlob && stateRef.current !== "ENDED") {
                            void persistCallAudio(audioBlob, {
                                sessionId: session.id, characterId: r.characterId, text: displayText,
                            speaker: remarkFor(r.characterId, r.characterName),
                            }).then(ref => {
                                if (!ref) return;
                                const target = loadChatMessages(session.id).find(item => item.id === aiMsg.id);
                                if (!target) return;
                                updateChatMessage(aiMsg.id, {
                                    mediaData: { ...(target.mediaData || {}), callAudioRef: ref },
                                });
                            });
                        }
                    } catch (e) {
                    if (controller.signal.aborted || generationRef.current !== controller) return;
                    audioAbortRef.current = null;
                    if (stateRef.current !== "ENDED" && !(e instanceof DOMException && e.name === "AbortError")) {
                        console.warn("[GroupCall] TTS failed:", e);
                        await revealCallLines(speechText, showSubtitle, current, paragraph);
                    }
                }
                }
                if (!controller.signal.aborted && generationRef.current === controller) setSpeakingCharId(null);
            };
            let results: {characterId: string; characterName: string; responseText: string}[];
            try {
                results = await generateGroupChatCompletion({...session,streamOnline:p.streaming}, messagesRef.current, undefined, {
                appTags: ["group_chat", isVideo ? "video" : "voice"],
                disableTools: true,
            signal:controller.signal,
            ...callApiOverride(p),
            callNote:["当前为群通话。遵守原有说话人标记，每条只说一句完整的口语，以句末标点结尾，长回复按原格式逐句另起一行。用户要求讲故事、解释或详细叙述时，可以自然展开，不要为了追求短句而删掉内容。不要输出动作描写。",callLanguageNote(p.languages.output),opening ? CALL_OPENING_NOTE : '', CALL_MEMORY_NOTE,callMicrophoneNote(microphoneMutedRef.current, inputMode === "text"),voiceHint,closing.note].filter(Boolean).join("\n"),
                onCallSentence: p.streaming && p.languages.output !== "en" ? (r, index) => {
                    if (controller.signal.aborted || generationRef.current !== controller) return;
                    const speakableText = splitCallResponse(r.responseText).text;
                    if (speakableText) prefetch(cleanCallControls(speakableText), r.characterId);
                    published.set(index, (published.get(index) || "") + r.responseText);
                    queue = queue.then(async () => { if (!failed) await deliver(r); prepared.delete(r.characterId + "\n" + r.responseText.trim()); }).catch(error => { failed = error; });
                } : undefined,
                });
            } finally { await queue; }
            if (failed) throw failed;
            if (controller.signal.aborted || generationRef.current !== controller) return;
            for (const [index, r] of results.entries()) {
                const prefix = published.get(index) || "";
                if (prefix && !r.responseText.trimStart().startsWith(prefix.trimEnd())) throw new Error("已朗读内容与最终回答不一致，本轮已停止。");
                const tail = prefix ? r.responseText.trimStart().slice(prefix.trimEnd().length).trim() : r.responseText;
                shouldEnd ||= closing.finish(splitCallResponse(r.responseText).text);
                for (const line of callReplyLines(tail)) await deliver({...r, responseText: line});
            }

        if (controller.signal.aborted || generationRef.current !== controller) return;
        if(shouldEnd){hangupRef.current();return;}
            if (stateRef.current !== "ENDED") {
                // 先释放当前控制器，再让队列在 IDLE 时补发下一条。
                generationRef.current = null;
                autoChatNotifyRef.current?.assistantSpoke(true, nextCallDelay(results.map(r => r.responseText).join('\n')));
                stateRef.current = "IDLE";
                setCallState("IDLE");
            }
        } catch (error: unknown) {
            console.error("[GroupCall] Error:", error);
            if (controller.signal.aborted || generationRef.current !== controller) return;
            if (stateRef.current !== "ENDED") {
                generationRef.current = null;
                setSubtitles(prev => [...prev, {
                    id: `err-${Date.now()}`, role: "assistant",
                    text: `⚠️ ${error instanceof Error ? error.message : String(error)}`,
                }]);
                autoChatNotifyRef.current?.assistantSpoke(false);
                stateRef.current = "IDLE";
                setCallState("IDLE");
            }
        } finally { if(generationRef.current===controller) generationRef.current=null; }
    }, [isVideo, session, playCallAudio]);

    // ── Auto-listen ──────────────────────────────────

    const openedRef = useRef(false);
    useEffect(() => {
        if (initiator !== 'user' || openedRef.current || callState !== 'IDLE' || stateRef.current !== 'IDLE') return;
        openedRef.current = true;
        void runConversationTurn(undefined, '', true);
    }, [callState, initiator, runConversationTurn]);
    runTurnRef.current=runConversationTurn;

    const startListening = useCallback(() => {
        if (holdToTalk || autoMic) return; // 按住说话模式不用 Web Speech 自动监听
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
        setInterimText("");
        interimTextRef.current = "";

        const stt = createSTTSession({
            onInterim: (text) => {
                setInterimText(text);
                                if (text.trim() && !interimTextRef.current) autoChatNotifyRef.current?.userSpoke();
                interimTextRef.current = text;
                if (stateRef.current === "IDLE") setCallState("USER_SPEAKING");
            },
            onFinal: (text) => {
                text = correctRecognition(text);
                sttRef.current = null;
                if (text.trim()) runConversationTurn(text.trim());
                else { setInterimText(""); setCallState("IDLE"); }
            },
            onError: (error) => {
                console.warn("[GroupCall] STT error:", error);
                sttRef.current = null;
                setInterimText("");
                if (stateRef.current === "USER_SPEAKING" || stateRef.current === "IDLE") setCallState("IDLE");
            },
            onNoSpeech: () => {
                sttRef.current = null;
                if (stateRef.current === "IDLE" || stateRef.current === "USER_SPEAKING") {
                    setTimeout(() => { if (stateRef.current === "IDLE") startListening(); }, 300);
                }
            },
            onEnd: () => {
                sttRef.current = null;
                if (stateRef.current === "USER_SPEAKING" || stateRef.current === "IDLE") {
                    const fallback = correctRecognition(interimTextRef.current);
                    if (fallback.trim()) runConversationTurn(fallback.trim());
                    else { setInterimText(""); setCallState("IDLE"); }
                }
            },
        }, prefsRef.current.languages.input === "en" ? "en-US" : "zh-CN");

        sttRef.current = stt;
        if (stt.isSupported) stt.start();
    }, [androidTextInputOnly, holdToTalk, runConversationTurn, characters]);

    useEffect(() => {
        if (holdToTalk || autoMic) return; // 按住说话模式无自动监听
        if (inputMode === "text" && sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
            setInterimText("");
        }
        if (!androidTextInputOnly && inputMode === "voice" && callState === "IDLE" && !isMuted) {
            const timer = setTimeout(() => {
                if (stateRef.current === "IDLE") startListening();
            }, 500);
            return () => clearTimeout(timer);
        }
        if (isMuted && sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
    }, [androidTextInputOnly, holdToTalk, callState, isMuted, inputMode, startListening]);

    const handleInputModeToggle = useCallback(() => {
        if (androidTextInputOnly) {
            if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
            setInterimText("");
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
            setInputMode("text");
            return;
        }
        if (inputMode === "voice") {
            if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
            setInterimText("");
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
            setInputMode("text");
        } else {
            setInputMode("voice");
        }
    }, [androidTextInputOnly, inputMode]);

    const replyQueue = useCallReplyQueue({
        callState,
        callStateRef: stateRef,
        runTurn: (text, hint) => { void runConversationTurn(text, hint); },
        active: callState !== "CONNECTING" && callState !== "ENDED",
    });
    const handleTextSubmit = useCallback(() => {
        const text = typedText.trim();
        if (!text || callState === "CONNECTING" || callState === "ENDED") return;
        if (stateRef.current === "IDLE") {
            const stt = sttRef.current; sttRef.current = null; stt?.abort();
        }
        if (replyQueue.submit(text) !== "rejected") setTypedText("");
    }, [typedText, callState, replyQueue.submit]);

    // 按住说话（非 iOS）：按下录音，松开转写后回填输入框。群聊无单角色绑定，
    // 识别配置取第一个可用的 OpenAI 兼容语音配置。



    const holdInput = useHoldToTalk({
        canStart: () => stateRef.current === "IDLE" && !generationRef.current,
        onRecordingStart: () => {
            stateRef.current = "USER_SPEAKING";
            setCallState("USER_SPEAKING");
            setInterimText("");
        },
        onTranscribeStart: () => {
            if (stateRef.current === "USER_SPEAKING") {
                stateRef.current = "PROCESSING";
                setCallState("PROCESSING");
            }
        },
        callAudio: true,
        onTranscript: (text, _audio, hint) => {
            void runConversationTurn(text, hint);
            setInterimText("");
        },
        onError: (message) => {
            setSubtitles(prev => [...prev, { id: `stt-err-${Date.now()}`, role: "assistant", text: `⚠️ ${message}` }]);
            if (!generationRef.current && (stateRef.current === "USER_SPEAKING" || stateRef.current === "PROCESSING")) {
                stateRef.current = "IDLE";
                setCallState("IDLE");
            }
        },
    });

    useEffect(() => {
        if (callState === "ENDED") holdInput.cancel();
        else if ((minimized || inputMode !== "voice") && holdInput.recState !== "idle") holdInput.cancel("录音已取消");
    }, [callState, minimized, inputMode, holdInput.recState, holdInput.cancel]);

    // ── Hangup ──────────────────────────────────────
    const handleHangup = useCallback(() => {
        // 挂断时收掉安卓壳的原生浮窗
        if(stateRef.current === "ENDED") return;
        captureRef.current?.abort();generationRef.current?.abort();
        stopShellCallOverlay();
        stateRef.current = "ENDED";
        setCallState("ENDED");
        if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
        if (audioAbortRef.current) { audioAbortRef.current(); audioAbortRef.current = null; }
        if (window.speechSynthesis) window.speechSynthesis.cancel();

        pushChatMessage({
            sessionId: session.id, role: "user",
            content: `[群${callTypeLabel}已结束](时长 ${formatTime(callDuration)})`,
        });

        setTimeout(() => onEnd(), 1500);
    }, [session.id, callDuration, onEnd, callTypeLabel]);

    hangupRef.current=handleHangup;
    // 待发送队列：角色说话/思考时发来的消息先排队，空闲后自动补发，
    // 不再像从前那样忙就直接丢掉（浮窗回复条尤其容易空发）。


    // 自动搭话：没人出声时让群里随机某位主动找话说（与语音/视频通话同一套配置）。
    // 放在 runConversationTurn / handleHangup 之后，避免 const 的暂时性死区。
    const autoChat = useCallAutoChat({
        active: callState !== "CONNECTING" && callState !== "ENDED",
        callStateRef: stateRef,
        runTurn: () => { autoCount.current++; void runConversationTurn(); },
        beforeTrigger: () => {
            // 触发前先停掉在听的识别，免得把角色自己的声音录进去
            if (sttRef.current) {
                sttRef.current.abort();
                sttRef.current = null;
            }
            setInterimText("");
        },
    });
    autoConfig.current=autoChat.config;
    autoChatNotifyRef.current = {
        userSpoke: autoChat.notifyUserSpoke,
        assistantSpoke: autoChat.notifyAssistantSpoke,
    };

    // 通话音频会话 + 卸载兜底：不经挂断键退出时释放识别与在途播放，
    // 防止识别自动重启循环在后台无限自我重启、麦克风永不归还（详见 voice-call-screen）。
    useEffect(() => {
        setCallAudioSessionActive(true);
        return () => {
            stateRef.current = "ENDED";
            if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
            captureRef.current?.abort();generationRef.current?.abort();
            if (audioAbortRef.current) { audioAbortRef.current(); audioAbortRef.current = null; }
            setCallAudioSessionActive(false);
        };
    }, []);

    // 安卓壳原生浮窗：切到别的 App 时挂一个能浮在上层的小窗。
    // 三个通话屏共用同一个 hook；放在 handleHangup 之后，避免 const 的暂时性死区。
    const latestLine = preferences.subtitles ? subtitles.slice().reverse().find(item => item.role === "assistant") : undefined;
    const caption = latestLine?.senderName ? latestLine.senderName + " · " + latestLine.text : latestLine?.text || "";
    const overlayAvatar = characters.find(c => c.id === latestLine?.senderCharacterId)?.avatar || characters[0]?.avatar || null;
    useShellCallOverlay({
        caption,
        captionId: latestLine?.id,
        active: callState !== "ENDED" && callState !== "CONNECTING",
        label: `群${callTypeLabel} (${characters.length + 1}人)`,
        name: `群${callTypeLabel}`,
        // 按群的第一个角色取「语音转文字」绑定；取不到就走全局默认
        characterId: undefined, // 群通话使用全局绑定，与群通话主界面一致
        avatar: overlayAvatar,
        getDuration: () => callDurationRef.current,
        // 浮窗里发来的消息一律进队列：忙时排队、空闲时自动补发，不再静默丢弃
        onReply: (text) => { replyQueue.submit(text); },
        onHangup: () => handleHangup(),
        onRestore,
        onTick: (seconds) => {
            // 只前进、不后退：避免时长来回跳、挂断写进记录的时长跟着乱
            if (seconds > callDurationRef.current) {
                callStartRef.current = Date.now() - seconds * 1000;
                callDurationRef.current = seconds;
                setCallDuration(seconds);
            }
        },
    });

    // ── Control buttons (shared between voice and video) ──
    const renderTextInputPanel = (floating = false) => {
        if (inputMode !== "text" || callState === "CONNECTING" || callState === "ENDED") return null;
        return (
            <form
                className={`call-text-input-panel ${floating ? "videocall-text-input-panel gcall-video-text-input-panel" : "voicecall-text-input-panel gcall-text-input-panel"}`}
                onSubmit={(e) => {
                    e.preventDefault();
                    handleTextSubmit();
                }}
            >
                <div className="call-text-input-shell">
                    <input
                        value={typedText}
                        onChange={e => setTypedText(e.target.value)}
                        className="call-text-input"
                        placeholder="输入回复；通话忙时将排队发送"
                        disabled={false}
                    />
                    <button
                        type="submit"
                        className="call-text-send-btn"
                        disabled={!typedText.trim()}
                        aria-label="发送"
                    >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M12 19V5" />
                            <path d="M5 12l7-7 7 7" />
                        </svg>
                    </button>
                </div>
            </form>
        );
    };

    const renderControls = () => {
        if (callState !== "ENDED" && callState !== "CONNECTING") {
            if (holdToTalk) {
                return (
                    <>
                        {/* 输入方式切换（按住说话模式不需要持续开麦，静音位改放 Aa 切换） */}
                        <button
                            onClick={handleInputModeToggle}
                            className={`ui-call-btn ${isVideo ? "ui-call-btn-sm" : ""} ui-call-btn-muted`}
                            aria-label={inputMode === "voice" ? "切换到文字输入" : "切换到语音输入"}
                        >
                            {inputMode === "voice" ? (
                                <span className="ui-call-input-text-icon">Aa</span>
                            ) : (
                                <svg width={isVideo ? 22 : 24} height={isVideo ? 22 : 24} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                    <line x1="12" y1="19" x2="12" y2="22" />
                                </svg>
                            )}
                        </button>

                        {/* 按住说话主按钮（文字模式下点按切回语音） */}
                        <button
                            className={`ui-call-mic ${isVideo ? "" : "ui-call-mic-lg"}`}
                            style={{ touchAction: "none" }}
                            data-state={
                                inputMode === "text" ? "text"
                                    : holdInput.recState === "recording" ? "speaking"
                                    : callState === "IDLE" ? "idle"
                                    : "busy"
                            }
                            aria-label={inputMode === "text" ? "切换到语音输入" : "按住说话"}
                            title={inputMode === "text" ? "切换到语音输入" : "按住说话"}
                            {...(inputMode === "voice" ? holdInput.pressHandlers : { onClick: handleInputModeToggle })}
                        >
                            {inputMode === "text" ? (
                                <span className="ui-call-input-text-icon">Aa</span>
                            ) : (
                                <svg width={isVideo ? 28 : 32} height={isVideo ? 28 : 32} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                    <line x1="12" y1="19" x2="12" y2="22" />
                                </svg>
                            )}
                        </button>

                        <button onClick={handleHangup} className={`ui-call-btn ${isVideo ? "ui-call-btn-sm" : ""} ui-call-btn-danger`} aria-label="挂断">
                            <svg width={isVideo ? 22 : 24} height={isVideo ? 22 : 24} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                <line x1="23" y1="1" x2="1" y2="23" />
                            </svg>
                        </button>
                    </>
                );
            }
            if (androidTextInputOnly) {
                return (
                    <button onClick={handleHangup} className={`ui-call-btn ${isVideo ? "ui-call-btn-sm" : ""} ui-call-btn-danger`} aria-label="挂断">
                        <svg width={isVideo ? 22 : 24} height={isVideo ? 22 : 24} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                            <line x1="23" y1="1" x2="1" y2="23" />
                        </svg>
                    </button>
                );
            }

            return (
                <>
                    <button
                        onClick={() => setIsMuted(!isMuted)}
                        className={`ui-call-btn ${isVideo ? "ui-call-btn-sm" : ""} ui-call-btn-muted`}
                        {...(isMuted ? { "data-checked": "" } : {})}
                    >
                        {isMuted ? (
                            <svg width={isVideo ? 22 : 24} height={isVideo ? 22 : 24} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <line x1="1" y1="1" x2="23" y2="23" />
                                <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
                                <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .76-.13 1.48-.35 2.15" />
                                <line x1="12" y1="19" x2="12" y2="23" /><line x1="8" y1="23" x2="16" y2="23" />
                            </svg>
                        ) : (
                            <svg width={isVideo ? 22 : 24} height={isVideo ? 22 : 24} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                <line x1="12" y1="19" x2="12" y2="22" />
                            </svg>
                        )}
                    </button>

                    <button
                        onClick={handleInputModeToggle}
                        className={`ui-call-mic ${isVideo ? "" : "ui-call-mic-lg"}`}
                        data-state={
                            inputMode === "text" ? "text"
                                : callState === "USER_SPEAKING" ? "speaking"
                                : callState === "IDLE" ? (isMuted ? "idle-muted" : "idle")
                                : "busy"
                        }
                        aria-label={androidTextInputOnly ? "文字输入" : inputMode === "voice" ? "切换到文字输入" : "切换到语音输入"}
                        title={androidTextInputOnly ? "安卓浏览器使用文字输入" : inputMode === "voice" ? "切换到文字输入" : "切换到语音输入"}
                    >
                        {inputMode === "text" ? (
                            <span className="ui-call-input-text-icon">Aa</span>
                        ) : (
                            <svg width={isVideo ? 28 : 32} height={isVideo ? 28 : 32} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                <line x1="12" y1="19" x2="12" y2="22" />
                            </svg>
                        )}
                    </button>

                    <button onClick={handleHangup} className={`ui-call-btn ${isVideo ? "ui-call-btn-sm" : ""} ui-call-btn-danger`}>
                        <svg width={isVideo ? 22 : 24} height={isVideo ? 22 : 24} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                            <line x1="23" y1="1" x2="1" y2="23" />
                        </svg>
                    </button>
                </>
            );
        }
        if (callState === "CONNECTING" && initiator === "character") {
            return (
                <>
                    <button
                        onClick={() => {
                            pushChatMessage({
                                sessionId: session.id, role: "user",
                                content: `[我拒绝了群${callTypeLabel}]`,
                            });
                            onEnd();
                        }}
                        className="ui-call-btn ui-call-btn-danger"
                    >
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                            <line x1="23" y1="1" x2="1" y2="23" />
                        </svg>
                    </button>
                    <button onClick={() => setCallState("IDLE")} className="ui-call-btn ui-call-btn-success">
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
                        </svg>
                    </button>
                </>
            );
        }
        if (callState === "CONNECTING") {
            return (
                <button
                    onClick={() => {
                        pushChatMessage({
                            sessionId: session.id, role: "user",
                            content: `[我取消了群${callTypeLabel}]`,
                        });
                        onEnd();
                    }}
                    className="ui-call-btn ui-call-btn-danger"
                >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                        <line x1="23" y1="1" x2="1" y2="23" />
                    </svg>
                </button>
            );
        }
        return <div className="ts-14 opacity-70">通话已结束</div>;
    };

    // ── MINIMIZED (悬浮窗) ──────────────────────────
    // 与单聊一致：缩成小窗后通话继续，点一下回全屏。群聊没有单一角色，
    // 背景优先用会话背景，其次取首位成员头像。
    if (minimized) {
        return (
            <CallMiniWindow
                imageUrl={overlayAvatar}
                caption={caption}
                activeCaption={caption}
                captionId={latestLine?.id}
                title={`群${callTypeLabel}`}
                meta={[`${characters.length + 1}人`, formatTime(callDuration)]}
                ariaLabel={`返回群${callTypeLabel}`}
                onRestore={onRestore}
                // 长按小窗就地回复，不必先跳回通话界面
                onReply={(text, hint) => replyQueue.submit(text, hint) !== "rejected"}
                pendingCount={replyQueue.pending}
            />
        );
    }

    // ── VIDEO MODE RENDER ───────────────────────────
    if (isVideo) {
        // Grid: participants + self-cam — auto layout to fit screen
        const totalSlots = characters.length + 1; // +1 for self
        // Decide columns: 1 col for ≤2, 2 cols for ≤6, 3 cols for more
        const cols = totalSlots <= 2 ? 1 : totalSlots <= 6 ? 2 : 3;

        return (
            <div className="gcall-video-root voicecall-controls call-keyboard-shift" style={keyboardOffsetStyle}>
                <CallVolumeControl />
                {/* 待发送提示：群里说完这轮就会自动发出去，避免以为消息丢了 */}
                {replyQueue.pending > 0 && (
                    <div
                        style={{
                            position: "absolute", top: 12, left: "50%", transform: "translateX(-50%)",
                            zIndex: 45, padding: "4px 12px", borderRadius: 999,
                            background: "rgba(20,20,26,0.8)", backdropFilter: "blur(8px)",
                            fontSize: 11.5, color: "#fff", whiteSpace: "nowrap",
                        }}
                    >
                        对方说完就发 · 还有 {replyQueue.pending} 条
                    </div>
                )}
                {/* 自动搭话：没人出声时让群里随机某位主动找话说 */}
                {callState !== "CONNECTING" && callState !== "ENDED" && (
                    <CallAutoChatControl config={autoChat.config} onUpdate={autoChat.update} />
                )}
                {onMinimize && callState !== "ENDED" && callState !== "CONNECTING" && (
                    <button
                        type="button"
                        className="call-back-btn"
                        onClick={onMinimize}
                        aria-label="缩小通话"
                        title="缩小通话"
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M15 18l-6-6 6-6" />
                        </svg>
                    </button>
                )}
                {/* Video grid */}
                <div
                    className="flex-1 min-h-0 grid gap-[2px] overflow-hidden"
                    data-cols={cols}
                >
                    {/* Each character's video tile */}
                    {characters.map(char => {
                        const isSpeaking = speakingCharId === char.id;
                        const tileBg = resolvedBgs[char.id];
                        return (
                            <div key={char.id} className="gcall-video-tile"
                                style={tileBg ? { backgroundImage: `url(${tileBg})`, backgroundSize: "cover", backgroundPosition: "center" } : undefined}
                            >
                                {!tileBg && (char.avatar ? (
                                    <img
                                        src={char.avatar}
                                        alt={char.name}
                                        className={`w-full h-full object-cover transition-opacity duration-300 ${callState === "CONNECTING" ? "gcall-video-avatar-dim" : "gcall-video-avatar-bright"}`}
                                    />
                                ) : (
                                    <div className="gcall-video-tile-fallback">
                                        <span className="ts-40 opacity-60">{char.name?.[0] || "?"}</span>
                                    </div>
                                ))}
                                <div className="gcall-video-tile-name videocall-name">{remarkFor(char.id, char.name)}</div>
                                {isSpeaking && <div className="gcall-video-speaking-ring" />}
                            </div>
                        );
                    })}

                    {/* Self-cam tile */}
                    <div className="gcall-video-tile-self"
                        style={resolvedBgs["self"] ? { backgroundImage: `url(${resolvedBgs["self"]})`, backgroundSize: "cover", backgroundPosition: "center" } : undefined}
                    >
                        {!resolvedBgs["self"] && (userAvatarRef.current ? (
                            <img
                                src={userAvatarRef.current}
                                alt={userNameRef.current}
                                className="w-full h-full object-cover"
                            />
                        ) : (
                            <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" opacity={0.5}>
                                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                                <circle cx="12" cy="7" r="4" />
                            </svg>
                        ))}
                        <div className="gcall-video-tile-name videocall-name">{userNameRef.current}</div>
                    </div>
                </div>

                {/* Top info overlay */}
                <div className="absolute top-0 left-0 right-0 z-10 gcall-topbar gcall-topbar-video">
                    <div className="gcall-topbar-title videocall-name">
                        群{callTypeLabel} ({characters.length + 1}人)
                    </div>
                    <div
                        className="gcall-topbar-sub videocall-name"
                        {...(callState === "CONNECTING" || callState === "PROCESSING" ? { "data-anim": "" } : {})}
                    >
                        {callState !== "CONNECTING" && callState !== "ENDED" ? `${formatTime(callDuration)} · ` : ""}
                        {stateLabel()}
                    </div>
                </div>

                {/* Subtitle overlay at bottom */}
                <div className="call-subtitles-log call-subtitles-log-video" ref={subtitleScrollRef}>
                    {subtitles.map((sub) => (
                        <div
                            key={sub.id}
                            className="call-subtitle"
                            data-role={sub.role}
                        >
                            {sub.senderName && <div className="call-subtitle-sender">{sub.senderName}</div>}
                            <BilingualTextBlock text={sub.text} mode="plain" className="call-subtitle-bilingual" defaultExpanded={session.collapseBilingualTranslation !== false ? false : true} />
                        </div>
                    ))}
                    {interimText && callState === "USER_SPEAKING" && (
                        <div className="call-subtitle" data-interim="">{interimText}</div>
                    )}
                </div>

                {renderTextInputPanel(true)}

                {/* Bottom controls with gradient */}
                <div className="videocall-controls-gradient">
                    {renderControls()}
                </div>
            </div>
        );
    }

    // ── VOICE MODE RENDER ───────────────────────────
    return (
        <div className="gcall-root call-voice-modern call-bg-default call-keyboard-shift"
            {...(inputMode === "text" && callState !== "CONNECTING" && callState !== "ENDED" ? { "data-text-input": "" } : {})}
            style={voiceBgResolved ? { ...keyboardOffsetStyle, background: `url(${voiceBgResolved}) center/cover no-repeat` } : keyboardOffsetStyle}
        >
            <div className="call-overlay" {...(voiceBgResolved ? { "data-has-image": "" } : {})} />

            <CallVolumeControl />

            {/* 待发送提示：群里说完这轮就会自动发出去，避免以为消息丢了 */}
            {replyQueue.pending > 0 && (
                <div
                    style={{
                        position: "absolute", top: 12, left: "50%", transform: "translateX(-50%)",
                        zIndex: 45, padding: "4px 12px", borderRadius: 999,
                        background: "rgba(20,20,26,0.8)", backdropFilter: "blur(8px)",
                        fontSize: 11.5, color: "#fff", whiteSpace: "nowrap",
                    }}
                >
                    对方说完就发 · 还有 {replyQueue.pending} 条
                </div>
            )}

            {showSettings && <CallSettingsPanel value={preferences} onChange={updatePreferences} auto={autoChat.config} onAuto={value=>{autoCount.current=0;autoChat.update(value);}} close={()=>setShowSettings(false)}/>}
            <button className="call-settings-open" onClick={()=>setShowSettings(true)} aria-label="通话设置">⚙</button>

            {onMinimize && callState !== "ENDED" && callState !== "CONNECTING" && (
                <button
                    type="button"
                    className="call-back-btn"
                    onClick={onMinimize}
                    aria-label="缩小通话"
                    title="缩小通话"
                >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M15 18l-6-6 6-6" />
                    </svg>
                </button>
            )}

            <div className="gcall-body voicecall-controls">
                {/* Top bar */}
                <div className="gcall-topbar">
                    <div className="gcall-topbar-title">群语音通话 ({characters.length + 1}人)</div>
                    <div
                        className="gcall-topbar-sub"
                        {...(callState === "CONNECTING" || callState === "PROCESSING" ? { "data-anim": "" } : {})}
                    >
                        {callState !== "CONNECTING" && callState !== "ENDED" ? `${formatTime(callDuration)} · ` : ""}
                        {stateLabel()}
                    </div>
                </div>

                {/* Participant grid */}
                <div className="gcall-grid">
                    {characters.map(char => {
                        const isSpeaking = speakingCharId === char.id;
                        return (
                            <div key={char.id} className="gcall-tile" {...(isSpeaking ? { "data-speaking": "" } : {})}>
                                <div className="gcall-tile-avatar">
                                    {char.avatar ? (
                                        <img src={char.avatar} alt={char.name} />
                                    ) : (
                                        <span className="gcall-tile-initial">{char.name?.[0] || "?"}</span>
                                    )}
                                </div>
                                <div className="gcall-tile-name">{remarkFor(char.id, char.name)}</div>
                                <div className="gcall-wave-bars">
                                    <div className="gcall-wave-bar" />
                                    <div className="gcall-wave-bar" />
                                    <div className="gcall-wave-bar" />
                                </div>
                            </div>
                        );
                    })}

                    {/* User self tile */}
                    <div
                        className="gcall-tile"
                        {...(callState === "USER_SPEAKING" ? { "data-speaking": "" } : {})}
                    >
                        <div className="gcall-tile-avatar">
                            {userAvatarRef.current ? (
                                <img src={userAvatarRef.current} alt={userNameRef.current} />
                            ) : (
                                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" opacity={0.5}>
                                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                                    <circle cx="12" cy="7" r="4" />
                                </svg>
                            )}
                        </div>
                        <div className="gcall-tile-name">{userNameRef.current}</div>
                        <div className="gcall-wave-bars">
                            <div className="gcall-wave-bar" />
                            <div className="gcall-wave-bar" />
                            <div className="gcall-wave-bar" />
                        </div>
                    </div>
                </div>

                {/* Subtitle overlay */}
                <div className="gcall-subtitle-overlay" ref={subtitleScrollRef}>
                    <div className="gcall-subtitle-spacer" aria-hidden="true" />
                    {subtitles.filter(sub => preferences.subtitles || sub.role === "user").map((sub) => (
                        <div key={sub.id} className="gcall-subtitle-bubble" data-role={sub.role}>
                            {sub.senderName && <div className="gcall-subtitle-sender">{sub.senderName}</div>}
                            <BilingualTextBlock text={sub.text} mode="plain" className="call-subtitle-bilingual" defaultExpanded={session.collapseBilingualTranslation !== false ? false : true} />
                        </div>
                    ))}
                    {interimText && callState === "USER_SPEAKING" && (
                        <div className="gcall-subtitle-bubble" data-interim="">{interimText}</div>
                    )}
                </div>

                {autoMic && inputMode==="voice" && <div className="call-mic-status" role="status">{micError ? <button onClick={()=>setMicError("")}>{micError} · 点此重试</button> : isMuted ? "麦克风已静音" : callState==="USER_SPEAKING" ? "正在收音 · 停顿后自动发送" : callState==="IDLE" ? "正在听 · 停顿后自动发送" : ""}</div>}
            {renderTextInputPanel(false)}

                {/* Controls bar */}
                <div className="gcall-controls-bar">
                    {renderControls()}
                </div>
            </div>

            {/* Connecting ring animation */}
            {callState === "CONNECTING" && (
                <div className="gcall-connecting-ring">
                    <div className="gcall-ring-circle" />
                    <div className="gcall-ring-circle gcall-ring-circle-delay" />
                </div>
            )}
        </div>
    );
}

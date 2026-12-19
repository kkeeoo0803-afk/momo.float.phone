"use client";
import { correctRecognition } from '@/lib/stt-corrections';
import { subscribeShellOverlayEvents } from '@/lib/shell-call-overlay';
import { nextCallDelay } from '@/lib/call-response';
import { cleanCallControls } from '@/lib/speech-text';
import { routeSection, revealCallLines } from "@/lib/call-speech";

import { callReplyLines } from "@/lib/call-speech";
import { splitActionNarrationText } from "@/lib/action-narration";
import { cleanCallDisplayText, stripActionsForSpeech } from "@/lib/speech-text";
import { closingTurn, stripHangup, emotionLimiter } from "@/lib/call-conversation";
import { loadCallPreferences, saveCallPreferences, prepareCallTranscript, callApiOverride, type CallPreferences } from "@/lib/call-preferences";
import { CallSettingsPanel } from "./call-settings-panel";
import { useCallSubtitles } from "./use-call-subtitles";
import { useState, useRef, useEffect, useCallback, type CSSProperties } from "react";
import { ChatSession, ChatMessage, loadChatContacts, loadChatMessages, pushChatMessage, getLatestCharacterStateValues, updateChatMessage, deleteChatMessage, resolveChatCharacterAvatar } from "@/lib/chat-storage";
import { getStatusRegionConfig, isCustomStatusRegionActive } from "@/lib/chat-status-region";
import type { StateValue } from "@/lib/chat-storage";
import { parseStateValues, mergeStateValues } from "@/lib/state-value-parser";
import { callMicrophoneNote, CALL_OPENING_NOTE, CALL_MEMORY_NOTE, parseCallResponse, splitCallResponse } from "@/lib/call-response";
import { generateChatCompletion, flattenCompletionResult, ChatEngineError } from "@/lib/chat-engine";
import { resolveUserIdentity } from "@/lib/settings-storage";
import { cancelFollowUp } from "@/lib/follow-up-service";
import { persistCallAudio, releaseCallAudioRef } from "@/lib/call-audio-storage";
import { isBinauralEnabled } from "@/lib/binaural";
import { suspendBailoutsForCall } from "@/lib/push-bailout-client";
import { createSTTSession, type STTSession } from "@/lib/stt-service";
import { resolveVoiceConfig, synthesizeSpeech, playCallSpeech, combineCallAudio, playCallAudioClips, playAudioBlob, playAudioBlobViaMediaElement, setCallAudioSessionActive } from "@/lib/tts-service";
import { takeRouteTag, type BinauralPlace, type CallNearHint } from "@/lib/binaural-rt";
import { transcribeBoundRecordingDetail } from "@/lib/stt-cloud";
import { listenForUtterance } from "@/lib/call-listener";
import { suspendKeepAliveForCall, resumeKeepAliveAfterCall } from "@/lib/use-weixin-bridge";
import { BilingualTextBlock } from "./message-bubble";
import { splitBilingualText } from "@/lib/bilingual-text";
import type { Character } from "@/lib/character-types";
import { useCallKeyboardOffsetStyle } from "./use-call-keyboard-offset";
import { CallSttWarningDialog, hideCallSttWarningPermanently, isCallSttWarningHidden } from "./call-stt-warning-dialog";
import { isAndroidBrowser, isIOSDevice } from "./voice-input-platform";
import { CallVolumeControl } from "./call-volume-control";
import { startIncomingCallVibration } from "@/lib/call-vibration";
import { useCallScreenSounds } from "@/lib/chat-sound";
import { CallMiniWindow } from "./call-mini-window";
import { CallSubtitleItem, type CallSubtitleAction } from "./call-subtitle-item";
import { type CallAutoChatConfig, MAX_TURNS_LIMIT, MIN_INTERVAL_SECONDS, loadCallAutoChatConfig, callDeadline, saveCallAutoChatConfig } from "@/lib/call-auto-chat";
import { isShellEnvironment, stopShellCallOverlay } from "@/lib/shell-call-overlay";
import { captureAndStoreScreenshot } from "@/lib/screenshot/engine";
import { sendShellNotification } from "@/lib/shell-notify";
import { loadChatSessions } from "@/lib/chat-storage";
import { beginTurn, type TurnHandle } from "@/lib/turn-coordinator";
import { useShellCallOverlay } from "./use-shell-call-overlay";
import { callLanguageNote, type CallLanguages } from "@/lib/call-languages";
import { useCallReplyQueue } from "./use-call-reply-queue";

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
    /** 这条字幕对应的聊天消息 id。编辑 / 删除 / 重新生成都要落到真实记录上，
     *  所以从 1.0.10 起不再用假 id（原先角色字幕是 ai-<时间戳>，定位不到记录）。 */
    messageIds?: string[];
    /** 实际送去合成语音的文本；重听时用它重新合成。用户的话没有这一项。 */
    speechText?: string;
    spatialRoute?: import("@/lib/spatial-route").SpatialPoint[];
};

type VoiceCallScreenProps = {
    session: ChatSession;
    character: Character;
    onEnd: () => void;
    onConnect?: () => void;
    answered?: boolean;
    initiator?: "user" | "character";
    /** 通话是否处于缩小的悬浮窗状态：通话继续（识别/播放/计时不停），界面缩为小窗 */
    minimized?: boolean;
    /** 点击左上角返回键：请求缩小为悬浮窗（通话继续，不挂断） */
    onMinimize?: () => void;
    /** 点击悬浮窗：请求恢复为全屏通话界面 */
    onRestore?: () => void;
};

/** 自动搭话设置里的数字输入框样式（深底浅字，随面板走） */
const AUTO_CHAT_INPUT_STYLE: CSSProperties = {
    width: 66,
    padding: "4px 6px",
    borderRadius: 8,
    border: "1px solid rgba(255,255,255,0.22)",
    background: "rgba(255,255,255,0.1)",
    color: "#fff",
    fontSize: 12,
    textAlign: "center",
};

/** 自动搭话按钮的默认落点（可拖动，拖动后位置记在本地）。
 *  默认靠右上：原先放左上时和「缩小通话」返回键叠在一起，返回键被挡住点不到。 */
const AUTO_CHAT_DEFAULT_POS: { x: number | null; y: number } = { x: null, y: 104 };
const AUTO_CHAT_POS_KEY = "call-auto-chat-btn-pos-v1";

/** 自动搭话按钮/面板的容器基础样式（具体位置由拖动状态决定） */
const AUTO_CHAT_BOX_BASE: CSSProperties = {
    position: "absolute",
    zIndex: 30,
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-end",
    gap: 6,
    touchAction: "none",
};

function stripBilingualForSpeech(text: string): string {
    return text
        .split("\n")
        .map(line => splitBilingualText(line)?.original || line)
        .join("\n");
}

// ── Component ───────────────────────────────────────

export function VoiceCallScreen({ session, character, onEnd, onConnect, answered = false, initiator = "user", minimized = false, onMinimize, onRestore }: VoiceCallScreenProps) {
    const iosDevice = useRef(isIOSDevice()).current;
    const autoMic = useRef(!iosDevice && typeof AudioContext !== "undefined" && typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia).current;
    const androidTextInputOnly = useRef(isAndroidBrowser() && !autoMic).current;
    const captureRef = useRef<AbortController | null>(null);
    const transcribingRef = useRef(false);
    const lastUserActivityRef = useRef(0);
    const [micStatus, setMicStatus] = useState("");
    const [micError, setMicError] = useState("");
    const [foreground, setForeground] = useState(() => typeof document === "undefined" || !document.hidden);
    const playCallAudio = useCallback(
        (blob: Blob, route?: BinauralPlace[] | null, near?: CallNearHint, spatialRoute?: import("@/lib/spatial-route").SpatialPoint[]) => {
            // 人声立体开关：开了就走 Web Audio 本地卷积（安卓也走），
            // 没开保持原行为（iOS 走 Web Audio，其余走媒体元素）
            // route 里是这句要走的路线，播放时会沿路线慢慢绕，不是硬切。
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
    const [showThoughts, setShowThoughts] = useState(false);
    useEffect(() => {
        if (!showThoughts) return;
        const close = (event: KeyboardEvent) => { if (event.key === "Escape") setShowThoughts(false); };
        window.addEventListener("keydown", close);
        return () => window.removeEventListener("keydown", close);
    }, [showThoughts]);
    const [thoughts, setThoughts] = useState<{ id: string; text: string }[]>([]);
    const [interimText, setInterimText] = useState("");
    const [isMuted, setIsMuted] = useState(false);
    const microphoneMutedRef = useRef(isMuted);
    microphoneMutedRef.current = isMuted;
    const [isSpeakerOn, setIsSpeakerOn] = useState(() => {
        if (typeof window === "undefined") return false;
        if (isShellEnvironment()) {
            const shell = (window as Window & { AndroidShell?: { isCallSpeakerphoneOn?: () => boolean } }).AndroidShell;
            return shell?.isCallSpeakerphoneOn?.() ?? true;
        }
        return false;
    });
    const speakerSinkRef = useRef<MediaDeviceInfo | null>(null);
    const previousSinkRef = useRef<string | null>(null);
    const [inputMode, setInputMode] = useState<"voice" | "text">(() => androidTextInputOnly ? "text" : "voice");
    const [typedText, setTypedText] = useState("");
    const [callStreaming, setCallStreaming] = useState(() => loadCallPreferences().streaming);
    const [languages, setLanguages] = useState<CallLanguages>(() => loadCallPreferences().languages);
    const streamingRef = useRef(callStreaming);
    streamingRef.current = callStreaming;
    const languagesRef = useRef(languages);
    languagesRef.current = languages;
    const [bgImageResolved, setBgImageResolved] = useState<string | null>(null);
    const [preferences, setPreferences] = useState(loadCallPreferences);
    const prefsRef = useRef(preferences); prefsRef.current = preferences;
    const [showSettings,setShowSettings] = useState(false);
    const limitEmotions = useRef(emotionLimiter());
    const turnNumber = useRef(0);
    const updatePreferences = (p:CallPreferences) => { prefsRef.current=p; setPreferences(p); saveCallPreferences(p); setCallStreaming(p.streaming); setLanguages(p.languages); languagesRef.current=p.languages; streamingRef.current=p.streaming; };

    // 通话是交互阻塞态：通话期间所有主动消息让路；挂断/卸载时 abort 当前通话 turn。
    const callTurnRef = useRef<TurnHandle | null>(null);
    useEffect(() => {
        const turn = beginTurn({ kind: "call", characterId: character.id, sessionId: session.id });
        callTurnRef.current = turn;
        return () => {
            turn?.abort();
            turn?.end();
            callTurnRef.current = null;
        };
    }, [character.id, session.id]);
    const [showSttWarning, setShowSttWarning] = useState(false);
    // 正在重听的字幕 id（按钮据此高亮）
    const [replayingId, setReplayingId] = useState<string | null>(null);

    // 已合成音频按字幕 id 缓存：重听直接放，不重复烧 TTS 额度。
    // 上限 20 段——一次长通话能攒下几十段，全留着内存扛不住，丢最旧的。
    const audioCacheRef = useRef<Map<string, Blob | Blob[]>>(new Map());
    const cacheAudio = (id: string, blob: Blob | Blob[]) => {
        const cache = audioCacheRef.current;
        cache.set(id, blob);
        while (cache.size > 20) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
        }
    };
    // 自动搭话：进通话时读一次配置；改动即时存盘并热生效
    const [autoChatConfig, setAutoChatConfig] = useState<CallAutoChatConfig>(() => loadCallAutoChatConfig());
    const [showAutoChatPanel, setShowAutoChatPanel] = useState(false);
    // 安卓壳里：切到别的 App 时用原生浮窗顶上（浮窗权限未开时给一条引导）。
    // 具体接线与引导标记由 useShellCallOverlay 提供，见下方调用处。
    // 自动搭话按钮的位置（可拖动，拖动后记在本地，下次通话沿用）
    const [autoChatPos, setAutoChatPos] = useState<{ x: number | null; y: number }>(() => {
        if (typeof window === "undefined") return { ...AUTO_CHAT_DEFAULT_POS };
        try {
            const raw = window.localStorage.getItem(AUTO_CHAT_POS_KEY);
            if (!raw) return { ...AUTO_CHAT_DEFAULT_POS };
            const parsed = JSON.parse(raw) as { x?: number | null; y?: number };
            return {
                x: typeof parsed.x === "number" ? parsed.x : null,
                y: typeof parsed.y === "number" ? parsed.y : AUTO_CHAT_DEFAULT_POS.y,
            };
        } catch {
            return { ...AUTO_CHAT_DEFAULT_POS };
        }
    });

    const sttRef = useRef<STTSession | null>(null);
    const audioAbortRef = useRef<(() => void) | null>(null);
    const turnAbortRef = useRef<AbortController | null>(null);
    const timerRef = useRef<NodeJS.Timeout | null>(null);
    const callStartRef = useRef<number>(0);
    const pausedAtRef = useRef<number | null>(null);
    const minimizedRef = useRef(false);
    const stateRef = useRef<string>("CONNECTING");
    const interimTextRef = useRef<string>("");  // ref 版本，闭包安全
    const sttWarningShownRef = useRef(false);
    // 自动搭话：下一次可开口的时刻（毫秒时间戳）
    const autoChatDeadlineRef = useRef<number>(0);
    // 本次通话已自动搭话条数（用户一开口清零）
    const autoTurnsRef = useRef(0);
    // 角色连着几轮没说出内容：等待时长按此翻倍，避免空转连发
    const emptyAutoTurnsRef = useRef(0);
    // 配置的 ref 快照：心跳里读最新值，不必因设置变化重建定时器
    const autoChatConfigRef = useRef<CallAutoChatConfig>(autoChatConfig);
    // handleHangup 依赖 callDuration（每秒都变），直接进 effect 依赖会让监听器
    // 每秒重装一次；用 ref 转发，订阅只建立一次。
    // （本次通话 id、原生事件订阅、计时校准都交给 useShellCallOverlay 了）
    const hangupRef = useRef<() => void>(() => {});
    // 时长的 ref 快照：同步给原生浮窗时读，避免把每秒变化的 callDuration 塞进 effect 依赖
    const callDurationRef = useRef(0);
    useEffect(() => { callDurationRef.current = callDuration; }, [callDuration]);
    // 自动搭话按钮的拖动状态
    const autoChatDragRef = useRef<{ id: number; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null);
    const autoChatBoxRef = useRef<HTMLDivElement | null>(null);
    const subtitleScrollRef = useCallSubtitles(subtitles, true, minimized);
    const messagesRef = useRef<ChatMessage[]>([]);
    const _initUi = resolveUserIdentity(session.contactId, "chat");
    const userNameRef = useRef<string>(_initUi?.name || "你");

    // Keep refs in sync
    useEffect(() => { stateRef.current = callState; }, [callState]);
    useEffect(() => { minimizedRef.current = minimized; }, [minimized]);

    // 缩小为悬浮窗：通话继续，不再「冻结」。
    //
    // 缩小后播放与计时继续。自动麦克风暂停，恢复全屏后重新监听，
    // 避免用户离开通话界面时把周围声音自动发出。
    useEffect(() => {
        if (!minimized) return;
        // 播放和计时不打断。麦克风交给下方 readyForVoice 控制。
        // Preserve the current transcript while changing presentation.
    }, [minimized]);

    // 来电等待接听：循环振动（开关在聊天主页，iOS 网页不支持自动无效果）
    // + 来电/致电铃声与挂断音（角色专属提示音优先，其余在"全局聊天信息 → 提示音"）
    useCallScreenSounds({ initiator, callState, session });
    useEffect(() => {
        if (initiator !== "character" || callState !== "CONNECTING") return;
        const stop = startIncomingCallVibration();
        return stop;
    }, [initiator, callState]);

    const handleSpeakerToggle = useCallback(async () => {
        const next = !isSpeakerOn;
        try {
            if (isShellEnvironment()) {
                const shell = (window as Window & { AndroidShell?: { setCallSpeakerphone?: (enabled: boolean) => boolean } }).AndroidShell;
                if (!shell?.setCallSpeakerphone?.(next)) throw new Error("扬声器切换失败，请检查手机音频设备");
            } else {
                const videoElements = Array.from(document.querySelectorAll("video,audio")) as Array<HTMLVideoElement | HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }>;
                const audioContext = typeof AudioContext !== "undefined" ? new AudioContext() : null;
                if (audioContext && audioContext.state === "suspended") await audioContext.resume();
                if (typeof navigator !== "undefined" && "mediaDevices" in navigator && "selectAudioOutput" in navigator.mediaDevices) {
                    const currentId = videoElements.find(item => "sinkId" in item)?.sinkId || "";
                    const sink = await (navigator.mediaDevices as MediaDevices & { selectAudioOutput: (options?: { deviceId?: string }) => Promise<MediaDeviceInfo> }).selectAudioOutput({ deviceId: next ? undefined : previousSinkRef.current || undefined });
                    if (!sink) throw new Error("没有选择音频输出设备");
                    for (const media of videoElements) {
                        if ("setSinkId" in media) await media.setSinkId(next ? sink.deviceId : previousSinkRef.current || "");
                    }
                    if (next) { previousSinkRef.current = currentId || null; speakerSinkRef.current = sink; }
                } else if (typeof navigator !== "undefined" && "mediaDevices" in navigator && typeof (HTMLMediaElement.prototype as HTMLMediaElement & { setSinkId?: unknown }).setSinkId === "function") {
                    const outputs = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === "audiooutput");
                    const target = outputs.find(device => /speaker|扬声器|built.?in|default/i.test(device.label)) || outputs.at(-1);
                    if (!target) throw new Error("当前浏览器没有可切换的扬声器设备");
                    if (next) previousSinkRef.current = videoElements.find(item => "sinkId" in item)?.sinkId || null;
                    for (const media of videoElements) if ("setSinkId" in media) await media.setSinkId(next ? target.deviceId : previousSinkRef.current || "");
                    speakerSinkRef.current = target;
                } else {
                    throw new Error("当前浏览器不支持切换扬声器，请在系统音频菜单中选择输出设备");
                }
            }
            setIsSpeakerOn(next);
        } catch (error) {
            if (isShellEnvironment()) setIsSpeakerOn(false);
            sendShellNotification("通话音频", error instanceof Error ? error.message : "扬声器切换失败", null, null);
        }
    }, [isSpeakerOn]);

    // Pause WeChat keep-alive while the call holds the mic/audio; restore on exit.
    useEffect(() => {
        suspendKeepAliveForCall();
        return () => { resumeKeepAliveAfterCall(); };
    }, []);

    // 通话音频会话 + 卸载兜底：不经挂断键退出（返回聊天页/切会话/组件被销毁）时，
    // 把识别、在途播放与音频会话全部释放。此前识别的自动重启循环在卸载后条件
    // 恒成立（stateRef 停在 IDLE），会在后台无限自我重启，麦克风永不归还，
    // 整页音频被钉在通话模式（语音条/试听音量巨大且音量键失灵）。
    useEffect(() => {
        setCallAudioSessionActive(true);
        return () => {
            stateRef.current = "ENDED";
            { const stt = sttRef.current; sttRef.current = null; stt?.abort(); }
            if (audioAbortRef.current) { audioAbortRef.current(); audioAbortRef.current = null; }
            setCallAudioSessionActive(false);
        };
    }, []);
    useEffect(() => { interimTextRef.current = interimText; }, [interimText]);

    const showSttCompatibilityWarning = useCallback(() => {
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        if (sttWarningShownRef.current || isCallSttWarningHidden()) return;
        sttWarningShownRef.current = true;
        setShowSttWarning(true);
    }, [androidTextInputOnly]);

    const handleNeverShowSttWarning = useCallback(() => {
        hideCallSttWarningPermanently();
        setShowSttWarning(false);
    }, []);

    // Scroll subtitles to bottom on change


    // ── Resolve voiceBackground from IndexedDB ──────

    useEffect(() => {
        if (!session.voiceBackground) {
            setBgImageResolved(null);
            return;
        }
        if (session.voiceBackground.startsWith("data:") || session.voiceBackground.startsWith("http")) {
            setBgImageResolved(session.voiceBackground);
            return;
        }
        // IndexedDB ID
        import("@/lib/chat-asset-storage").then(({ getChatImageFromIndexedDB }) => {
            getChatImageFromIndexedDB(session.voiceBackground!).then(dataUrl => {
                if (dataUrl) setBgImageResolved(dataUrl);
            });
        });
    }, [session.voiceBackground]);

    // ── Call timer ───────────────────────────────────

    useEffect(() => {
        if (callState === "CONNECTING" || callState === "ENDED") return;

        if (!callStartRef.current) {
            callStartRef.current = Date.now();
        }

        // 悬浮窗不再冻结计时：通话在后台继续，时长就该继续走。
        // pausedAtRef 的补偿保留着——若某次会话在旧版逻辑下进入过冻结态，
        // 恢复时仍能把那段时长补回起点，不会出现时长跳变。
        if (pausedAtRef.current !== null) {
            callStartRef.current += Date.now() - pausedAtRef.current;
            pausedAtRef.current = null;
        }

        timerRef.current = setInterval(() => {
            setCallDuration(Math.floor((Date.now() - callStartRef.current) / 1000));
        }, 1000);

        return () => {
            if (timerRef.current) clearInterval(timerRef.current);
        };
    }, [callState, minimized]);

    // ── Connecting animation (3s fake dial) ─────────

    useEffect(() => {
        cancelFollowUp(session.id);
        // 通话期间不打扰：撤掉这个会话已挂在服务端的离线预约。
        // 通话里系统看不见你的文字回复，会误判成沉默、到点弹一条主动消息
        //（只在通知里出现，聊天室里没有对应记录——人明明在电话里聊着）。
        void suspendBailoutsForCall(session.id);

        // Resolve user name
        const ui = resolveUserIdentity(session.contactId, "chat");
        userNameRef.current = ui?.name || "你";

        // Load existing messages for context
        messagesRef.current = loadChatMessages(session.id);

        // Insert system message (skip if already exists from strict mode remount)
        const lastCallStart = [...messagesRef.current].reverse().find(message => message.origin === "call" && message.content.includes("发起了语音通话"));
        const initRole = initiator === "character" ? "assistant" : "user";
        if (!lastCallStart || messagesRef.current[messagesRef.current.length - 1]?.id !== lastCallStart.id) {
            const callMsg = initiator === "character"
                ? `[我向${userNameRef.current}发起了语音通话]`
                : `[我向${character.name}发起了语音通话]`;
            const sysMsg = pushChatMessage({
                sessionId: session.id,
                role: initRole,
                content: callMsg,
                origin: "call",
            });
            messagesRef.current = [...messagesRef.current, sysMsg];
        }

        // User-initiated: auto-connect after 3s fake dial
        // Character-initiated: wait for user to accept
        let connectTimer: NodeJS.Timeout | undefined;
        if (initiator !== "character" || answered) {
            connectTimer = setTimeout(() => {
                if (stateRef.current !== "ENDED") { stateRef.current = "IDLE"; setCallState("IDLE"); }
            }, answered ? 0 : 3000);
        }

        return () => {
            if (connectTimer) clearTimeout(connectTimer);
            if (timerRef.current) clearInterval(timerRef.current);
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Track first connect
    useEffect(() => {
        if (callState !== "CONNECTING" && !hasConnectedRef.current) {
            hasConnectedRef.current = true;
        }
    }, [callState]);

    // ── Format time MM:SS ───────────────────────────

    const formatTime = (seconds: number) => {
        const m = Math.floor(seconds / 60);
        const s = seconds % 60;
        return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
    };

    // ── State label ─────────────────────────────────

    const stateLabel = (): string => {
        switch (callState) {
            case "CONNECTING": return initiator === "character" ? "来电..." : "正在呼叫...";
            case "IDLE": return isMuted ? "已静音" : "通话中";
            case "USER_SPEAKING": return "正在聆听...";
            case "PROCESSING": return "对方正在思考...";
            case "AI_SPEAKING": return "对方正在说话...";
            case "ENDED": return "通话已结束";
        }
    };

    // ── AI response processing (same logic as chat-room) ──

    const processAIResponse = useCallback((aiResponseText: string): { cleanParts: string[]; stateValues: StateValue[]; messageIds: string[]; speechMessageIds: string[] } => {
        // 本轮回合落进聊天记录的消息 id。字幕要带着它们，编辑 / 删除 / 重新生成
        // 才能定位到真实记录——而不只是改屏幕上那一行字。
        const createdMessageIds: string[] = [];
        // 本轮真正「被朗读」的消息 id：原音留档只挂在这些消息上。
        // 贴纸、红包这类没有台词的富媒体消息不挂，免得复听按钮重复又对不上语音。
        const speechMessageIds: string[] = [];
        // Use shared parseAIResponse for full rich media support (stickers, quotes, etc.)
        const previousState = getLatestCharacterStateValues(session.contactId);

        const { parts, stateValues, freshStateValues, statusPanel, innerMonologue } = parseCallResponse(aiResponseText, previousState);

        // 自定义状态栏渲染戳：不盖的话 custom 模式下 [状态栏] 原文按 markdown 渲染，看着像掉格式
        const statusRegionMode = statusPanel && isCustomStatusRegionActive(getStatusRegionConfig(session.id))
            ? ("custom" as const)
            : undefined;

        // Filter out non-chat action types (voice_call, video_call, poke, etc.)
        const chatParts = parts.filter(p =>
            !p.mediaType || !["voice_call", "video_call", "poke", "accept_red_packet", "decline_red_packet", "accept_transfer", "decline_transfer", "accept_payment_request", "decline_payment_request"].includes(p.mediaType)
        );

        if (innerMonologue) {
            setThoughts(prev => [...prev, { id: `thought-${Date.now()}-${Math.random()}`, text: innerMonologue }]);
        }

        // Save messages to storage
        if (chatParts.length === 0 && (statusPanel || innerMonologue)) {
            const aiMsg = pushChatMessage({
                sessionId: session.id,
                role: "assistant",
                content: "",
                statusPanel,
                statusRegionMode,
                innerMonologue,
                stateValues: stateValues.length > 0 ? stateValues : undefined,
                freshStateValues,
                origin: "call",
            });
            messagesRef.current = [...messagesRef.current, aiMsg];
            createdMessageIds.push(aiMsg.id);
        } else {
            const newMsgs = chatParts.map((part, idx) =>
                pushChatMessage({
                    sessionId: session.id,
                    role: "assistant",
                    content: part.mediaType ? part.content : cleanCallDisplayText(part.content),
                    mediaType: part.mediaType,
                    mediaData: part.mediaData,
                    // 标记来源为通话：折叠只收这类消息
                    origin: "call",
                    statusPanel: idx === 0 && statusPanel ? statusPanel : undefined,
                    statusRegionMode: idx === 0 && statusPanel ? statusRegionMode : undefined,
                    innerMonologue: idx === 0 && innerMonologue ? innerMonologue : undefined,
                    stateValues: idx === 0 && stateValues.length > 0 ? stateValues : undefined,
                    freshStateValues: idx === 0 ? freshStateValues : undefined,
                })
            );
            messagesRef.current = [...messagesRef.current, ...newMsgs];
            createdMessageIds.push(...newMsgs.map(m => m.id));
            chatParts.forEach((part, idx) => {
                if (!part.mediaType && part.content.trim() && newMsgs[idx]) {
                    speechMessageIds.push(newMsgs[idx].id);
                }
            });
        }
        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: session.id } }));

        // Return clean text parts for TTS (exclude rich media content)
        const cleanParts = chatParts
            .filter(p => !p.mediaType && p.content.trim())
            .map(p => p.content);

        return { cleanParts, stateValues, messageIds: createdMessageIds, speechMessageIds };
    }, [session.id, session.contactId]);

    // ── 自动搭话：安排下一次主动开口 ──────────────────
    //
    const lastSchedule = useRef({ at: 0, delay: 0 });
    const scheduleNextAutoChat = useCallback((delay = 0) => {
        lastSchedule.current = { at: Date.now(), delay };
        autoChatDeadlineRef.current = callDeadline(autoChatConfigRef.current, delay, lastSchedule.current.at);
    }, []);

    // ── Full conversation turn ──────────────────────

    const displayName = session.alias?.trim() || (!session.chatAccountId ? loadChatContacts().find(c => c.id === session.contactId || c.characterId === character.id)?.nickname?.trim() : "") || character.name;

    const runConversationTurn = useCallback(async (userText?: string, voiceHint = "", opening = false) => {
        if (stateRef.current === "ENDED") return;
        if (turnAbortRef.current && !turnAbortRef.current.signal.aborted) return;
        if (userText !== undefined) {
            userText = prepareCallTranscript(userText, [session.contactId, character.id], prefsRef.current.enhance, session.chatAccountId);
            if (!userText && !voiceHint) return;
        }
        const turnController = new AbortController();
        turnAbortRef.current = turnController;
        const callSignal = callTurnRef.current?.signal;
        const turnSignal = callSignal ? AbortSignal.any([callSignal, turnController.signal]) : turnController.signal;
    turnNumber.current++;
    const closing = closingTurn(userText, !userText && !voiceHint && autoChatConfigRef.current.maxTurns > 0 && autoTurnsRef.current >= autoChatConfigRef.current.maxTurns, prefsRef.current.proactive);
        captureRef.current?.abort();
        const streamOnline = streamingRef.current;
        const turnLanguages = { ...languagesRef.current };
        // 用户开口：自动搭话重新计数（上限按「你开口后」重新算）
        if (userText || voiceHint) {
            autoTurnsRef.current = 0;
            emptyAutoTurnsRef.current = 0;
            autoChatDeadlineRef.current = 0;
        }

        // 1. Save user message (skip for initial greeting)
        if (userText) {
            const userMsg = pushChatMessage({
                sessionId: session.id,
                role: "user",
                content: userText,
                // 标记来源为通话：折叠只收这类消息，通话期间在聊天室发的留在时间流
                origin: "call",
            });
            messagesRef.current = [...messagesRef.current, userMsg];
            // 通知聊天室刷新：通话屏在聊天室之外（CallLayer），不广播的话
            // 通话中落库的消息要等挂断（chat-call-ended）才会出现在聊天室里，
            // 折叠条也就一直不更新（用户实报「要挂掉才同步」）。
            window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: session.id } }));

            // Add user subtitle
            setSubtitles(prev => [...prev, { id: userMsg.id, role: "user", text: userText, messageIds: [userMsg.id] }]);
        }

        // 2. Switch to PROCESSING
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
                const task = synthesizeSpeech(text.trim(), config, { signal: turnSignal });
                // Attach rejection handling immediately while the previous clip plays.
                task.catch(() => {});
                prepared.set(key, task);
            };
            let spokenPrefix = "";
            const deliver = async (responseText: string) => {
                if (stateRef.current === "ENDED" || turnSignal.aborted || callTurnRef.current?.signal.aborted) return;
            // 4. Process response
            responseText = stripHangup(responseText);
            const { cleanParts, messageIds, speechMessageIds } = processAIResponse(responseText);
            // 角色可以在这句里写 @面前→左耳→右耳 指定走位：播的时候沿路线滑，
            // 但字幕和 TTS 都要把标记剔掉（不然会念出「左耳右耳」）。
            const routeTag = takeRouteTag(cleanParts.join("\n"));
            const displayText = cleanCallDisplayText(routeTag.text);
            const speechText = limitEmotions.current(stripActionsForSpeech(stripBilingualForSpeech(cleanCallControls(routeTag.text, isBinauralEnabled())), true), turnNumber.current);

            if (!displayText) {
                // 这轮角色没说出内容：下次等更久，避免空转连发
                emptyAutoTurnsRef.current += 1;
                scheduleNextAutoChat();
                return;
            }

            // 5. Add AI subtitle
            // 带上 messageIds 与实际朗读文本：前者让长按菜单能改到真实记录，
            // 后者让「重听」可以重新合成（不必从渲染后的富文本里再猜一遍）。
            const subtitleId = `ai-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
            const hasNarration = displayText !== stripActionsForSpeech(displayText);
            const narrationLines = hasNarration ? splitActionNarrationText(displayText).filter(part => part.type === "action").map(part => `（${part.text}）`) : [];
            const translations = displayText.split('\n').filter(line => splitBilingualText(line));
            let paragraph = 0;
            let currentSubtitleId = subtitleId;
            const showSubtitle = (text: string) => {
                if (turnSignal.aborted || turnAbortRef.current !== turnController) return;
                const id = paragraph++ === 0 ? subtitleId : subtitleId + "-" + paragraph;
                currentSubtitleId = id;
                const cleanText = cleanCallDisplayText(text);
                if (!cleanText) return;
                setSubtitles(prev => [...prev, { id, role: "assistant", text: cleanText, messageIds, speechText: text === displayText ? speechText : text, spatialRoute: routeTag.points }]);
            };
            const current = () => !turnSignal.aborted && turnAbortRef.current === turnController && stateRef.current !== "ENDED";

            // 6. TTS —— 缩成悬浮窗也照常播。
            // 原先这里遇到小窗直接静默返回，于是「正在生成时退出全屏」那句话
            // 永远没声音。用户要的是通话继续，语音就该继续。
            stateRef.current = "AI_SPEAKING";
            setCallState("AI_SPEAKING");

            const voiceConfig = resolveVoiceConfig(session.contactId);
            if (!voiceConfig || !speechText) {
                await revealCallLines(displayText, showSubtitle, current);
            } else {
                try {
                    const playback = playCallSpeech(speechText, voiceConfig,
                        (blob, index, total) => playCallAudio(blob, routeSection(routeTag.route, index, total), routeTag.near, routeSection(routeTag.points, index, total)), {
                            signal: turnSignal,
                            naturalPauses: true,
                            onStart: text => {
                                if (hasNarration && paragraph === 0) {
                                    for (const action of narrationLines) showSubtitle(action);
                                }
                                showSubtitle(translations.shift() || text);
                            },
                        onPlayed: clip => cacheAudio(currentSubtitleId, [clip]),
                            prepared: text => prepared.get(session.contactId + "\n" + text.trim()),
                            streamAudio: false,
                            enabled: () => stateRef.current !== "ENDED",
                        });
                    audioAbortRef.current = playback.abort;
                    const clips = await playback.promise;
                    if (audioAbortRef.current === playback.abort) audioAbortRef.current = null;
                    if (stateRef.current === "ENDED") return;
                    if (turnSignal.aborted || turnAbortRef.current !== turnController) return;
                    // Keep the original-audio archive contract. A single clip can
                    // be stored as before. Multi-clip archives use a lossless WAV
                    // assembled from decoded clips, never concatenated MP3 files.
                    void combineCallAudio(clips).then(audioBlob => {
                    if (audioBlob && stateRef.current !== "ENDED" && !turnSignal.aborted) {
                        void persistCallAudio(audioBlob, {
                            sessionId: session.id, characterId: session.contactId, text: displayText,
                            speaker: character.name,
                        }).then(ref => {
                            if (!ref) return;
                            if (turnSignal.aborted) { void releaseCallAudioRef(ref); return; }
                            const targetId = speechMessageIds[0];
                            const target = targetId && loadChatMessages(session.id).find(item => item.id === targetId);
                            if (!target) { void releaseCallAudioRef(ref); return; }
                            updateChatMessage(target.id, {
                                mediaData: { ...(target.mediaData || {}), callAudioRef: ref },
                            });
                        });
                    }
                    }).catch(error => console.warn("[CallReplay] audio archive failed", error));
                } catch (e) {
                    audioAbortRef.current = null;
                    if (stateRef.current !== "ENDED" && !(e instanceof DOMException && e.name === "AbortError")) {
                        console.warn("[VoiceCall] TTS failed:", e);
                        await revealCallLines(speechText, showSubtitle, current, paragraph);
                    }
                }
            }

            };
            // Read network deltas while the first sentence plays. Keep one ordered
            // speaker and wait for it even if generation ends with an error.
            let queue = Promise.resolve();
            let failed: unknown;

            let aiResponseText: string;
            try {
            const turnVoice = resolveVoiceConfig(session.contactId);
            aiResponseText = flattenCompletionResult(await generateChatCompletion({ ...session, streamOnline }, messagesRef.current, {
                appTags: ["chat", "voice"],
                ephemeralSystemNote: [
                    voiceHint,
                    turnVoice?.provider === "Minimax" && /^speech-2\.8-(hd|turbo)$/i.test(turnVoice.model?.trim() || "")
                        ? "语气标签遵循当前角色及其挂载世界书的规则，仅在语境需要时使用，不默认添加或重复使用。标签必须与对应台词写在同一行并紧贴台词，不能单独成行或作为独立语音片段。"
                        : "",
                    '当前正在语音通话。一行只说一句完整的口语，每句用句末标点结尾并换行。长回复逐句发送，不要挤成一段。用户要求讲故事、解释或详细叙述时，可以自然展开，不要为了追求短句而删掉内容。直接输出台词，不要把台词包成语音条或动作描写。不输出思考过程。保持角色设定、现有必要控制标记和适用的语气标签。',
                    opening ? CALL_OPENING_NOTE : '', CALL_MEMORY_NOTE,
                    callMicrophoneNote(microphoneMutedRef.current, inputMode === "text"),
                    callLanguageNote(turnLanguages.output),
                    closing.note,
                ].filter(Boolean).join('\n'),
                signal: turnSignal,
                ...callApiOverride(prefsRef.current),
            }, {
                onCallSentence: streamOnline && turnLanguages.output !== "en" ? text => {
                    if (stateRef.current === "ENDED" || turnSignal.aborted || failed) return;
                    const speakableText = splitCallResponse(text).text;
                    if (speakableText) prefetch(cleanCallControls(speakableText), session.contactId);
                    queue = queue.then(async () => {
                        if (failed || turnSignal.aborted || stateRef.current === "ENDED") return;
                        await deliver(text);
                        prepared.delete(session.contactId + "\n" + text.trim());
                        spokenPrefix += text;
                    }).catch(error => { failed = error; });
                } : undefined,
            }));
            } finally { await queue; }
            if (failed) throw failed;
            if (stateRef.current === "ENDED" || turnSignal.aborted || turnAbortRef.current !== turnController) return;
            const fullText = aiResponseText.trimStart();
            const prefix = spokenPrefix.trim();
            if (prefix && !fullText.startsWith(prefix)) {
                throw new Error("已朗读内容与最终回答不一致，本轮已停止。");
            }
            const remainingText = prefix ? fullText.slice(prefix.length).trim() : aiResponseText;
            for (const line of callReplyLines(remainingText)) await deliver(line);

        if (turnSignal.aborted || turnAbortRef.current !== turnController) return;
        if (closing.finish(splitCallResponse(aiResponseText).text)) { hangupRef.current(); return; }
        if (stateRef.current !== "ENDED") {
                turnAbortRef.current = null;
                emptyAutoTurnsRef.current = 0;
                scheduleNextAutoChat(nextCallDelay(aiResponseText));
                stateRef.current = "IDLE";
                setCallState("IDLE");
            }
        } catch (error: unknown) {
            console.error("[VoiceCall] Error:", error);
            if (turnSignal.aborted || turnAbortRef.current !== turnController) return;
            if (stateRef.current !== "ENDED") {
                turnAbortRef.current = null;
                setSubtitles(prev => [...prev, {
                    id: `err-${Date.now()}`,
                    role: "assistant",
                    text: `⚠️ ${error instanceof Error ? error.message : String(error)}`,
                }]);
                scheduleNextAutoChat();
                stateRef.current = "IDLE";
                setCallState("IDLE");
            }
        } finally {
            if (turnAbortRef.current === turnController) {
                turnAbortRef.current = null;
                if (stateRef.current !== "ENDED") { stateRef.current = "IDLE"; setCallState("IDLE"); }
            }
        }
    }, [session, iosDevice, processAIResponse, playCallAudio, scheduleNextAutoChat]);
    const openedRef = useRef(false);
    useEffect(() => {
        if (initiator !== 'user' || openedRef.current || callState !== 'IDLE' || stateRef.current !== 'IDLE') return;
        openedRef.current = true;
        void runConversationTurn(undefined, '', true);
    }, [callState, initiator, runConversationTurn]);


    // ── 安卓壳原生浮窗 ──────────────────────────────
    //
    // 原实现在这里手写接线，有两个坑：
    //   1. 依赖数组里放了 callState。通话中状态每秒都在 IDLE / 聆听 / 思考 / 说话
    //      之间跳，effect 每跳一次就 stop + start，浮窗被整个拆了重建、计时归零，
    //      表现为「一说话时长就跳、不说话又变回 0」。
    //   2. 启动时没带 elapsedSeconds，原生只能从 0 起数。
    // 现已统一改用 useShellCallOverlay（视频/群聊通话早就走它）：内部按「是否已接通」
    // 判定，状态切换不重建浮窗，并会把网页已通话秒数带给原生做基准。

    // ── 自动搭话：心跳 ───────────────────────────────
    //
    // 每秒看一眼：通话处于 IDLE（谁也没在说）、没超上限、已过随机等待点，
    // 就让角色主动开口。缩成小窗也照常触发——用户要的就是「挂着也一直聊」，
    // 只是触发前会停掉在听的识别，免得把角色自己的声音录进去。
    useEffect(() => {
        autoChatConfigRef.current = autoChatConfig;
        if (!autoChatConfig.enabled) {
            autoChatDeadlineRef.current = 0;
            return;
        }
        // 刚开启（或刚进通话）：从当下起算一个随机间隔
        const tick = () => {
            if (stateRef.current !== "IDLE" || transcribingRef.current || interimTextRef.current.trim() || Date.now() - lastUserActivityRef.current < 1800) return;
            const limit = autoChatConfigRef.current.maxTurns;
            if (limit > 0 && autoTurnsRef.current >= limit) return;
            const deadline = autoChatDeadlineRef.current;
            if (!deadline || Date.now() < deadline) return;
            autoTurnsRef.current += 1;
            autoChatDeadlineRef.current = 0;
            const stt = sttRef.current;
            sttRef.current = null;
            stt?.abort();
            setInterimText("");
            void runConversationTurn();
        };
        const timer = window.setInterval(tick, 1000);
        const unsubscribe = subscribeShellOverlayEvents(event => { if (event.action === 'tick') tick(); });
        return () => { window.clearInterval(timer); unsubscribe(); };
    }, [autoChatConfig, runConversationTurn]);

    // ── Auto-listen: 进入 IDLE 自动开始监听 ────────

    const startListening = useCallback(() => {
        if (autoMic || stateRef.current !== "IDLE" || (document.hidden && !isShellEnvironment()) || !canListenRef.current) return;
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        { const stt = sttRef.current; sttRef.current = null; stt?.abort(); }
        setInterimText("");
        interimTextRef.current = "";

        const stt = createSTTSession({
            onInterim: (text) => {
                if (sttRef.current !== stt || stateRef.current === "ENDED") return;
                lastUserActivityRef.current = Date.now();
                if (text.trim()) stateRef.current = "USER_SPEAKING";
                setInterimText(text);
                                if (text.trim() && !interimTextRef.current) autoChatDeadlineRef.current = 0;
                interimTextRef.current = text;
                // 有中间结果 → 切到 USER_SPEAKING
                if (stateRef.current === "IDLE") {
                    setCallState("USER_SPEAKING");
                }
            },
            onFinal: (text) => {
                text = correctRecognition(text);
                if (sttRef.current !== stt || stateRef.current === "ENDED") return;
                sttRef.current = null;
                if (text.trim()) {
                    runConversationTurn(text.trim());
                } else {
                    setInterimText("");
                    stateRef.current = "IDLE";
                setCallState("IDLE");
                }
            },
            onError: (error) => {
                if (sttRef.current !== stt || stateRef.current === "ENDED") return;
                console.warn("[VoiceCall] STT error:", error);
                sttRef.current = null;
                setInterimText("");
                showSttCompatibilityWarning();
                // 严重错误，回到 IDLE（会触发重新监听）
                if (stateRef.current === "USER_SPEAKING" || stateRef.current === "IDLE") {
                    stateRef.current = "IDLE";
                setCallState("IDLE");
                }
            },
            onNoSpeech: () => {
                if (sttRef.current !== stt || stateRef.current === "ENDED") return;
                // 没检测到语音 → 静默重新开始监听
                sttRef.current = null;
                if (stateRef.current === "IDLE" || stateRef.current === "USER_SPEAKING") {
                    stateRef.current = "IDLE";
                setCallState("IDLE");
                    setTimeout(() => {
                        if (stateRef.current === "IDLE" && !sttRef.current && canListenRef.current) {
                            startListening();
                        }
                    }, 300);
                }
            },
            onEnd: () => {
                if (sttRef.current !== stt || stateRef.current === "ENDED") return;
                // 没有 finalText 也没有 no-speech → 用 interimRef 兜底
                sttRef.current = null;
                if (stateRef.current === "USER_SPEAKING" || stateRef.current === "IDLE") {
                    const fallback = correctRecognition(interimTextRef.current);
                    if (fallback.trim()) {
                        runConversationTurn(fallback.trim());
                    } else {
                        setInterimText("");
                        stateRef.current = "IDLE";
                setCallState("IDLE");
                    }
                }
            },
        }, languagesRef.current.input === "en" ? "en-US" : "zh-CN");

        sttRef.current = stt;

        if (stt.isSupported) {
            stt.start();
        } else {
            sttRef.current = null;
            showSttCompatibilityWarning();
        }
    }, [androidTextInputOnly, autoMic, runConversationTurn, session.contactId, showSttCompatibilityWarning]);

    const readyForVoice = (foreground || isShellEnvironment()) && !isMuted && inputMode === "voice" && !replayingId;
    const canListenRef = useRef(readyForVoice);
    canListenRef.current = readyForVoice;
    const listenTurn = callState === "IDLE" || callState === "USER_SPEAKING";


    const runTurnRef = useRef(runConversationTurn);
    runTurnRef.current = runConversationTurn;
    useEffect(() => {
        const hide = () => {
            // A submitted recording must finish transcription across visibility changes.
            const stt = sttRef.current;
            sttRef.current = null;
            stt?.abort();
            setForeground(false);
        };
        const visibility = () => { if (document.hidden) hide(); else setForeground(true); };
        document.addEventListener("visibilitychange", visibility);
        window.addEventListener("pagehide", hide);
        window.addEventListener("pageshow", visibility);
        return () => {
            document.removeEventListener("visibilitychange", visibility);
            window.removeEventListener("pagehide", hide);
            window.removeEventListener("pageshow", visibility);
        };
    }, []);
    useEffect(() => {
        if (readyForVoice && listenTurn) return;
        const stt = sttRef.current;
        sttRef.current = null;
        stt?.abort();
        if (stateRef.current === "USER_SPEAKING" && !transcribingRef.current) {
            stateRef.current = "IDLE";
            setCallState("IDLE");
            setInterimText("");
        }
    }, [readyForVoice, listenTurn]);
    useEffect(() => {
        if (autoMic || androidTextInputOnly || !readyForVoice || callState !== "IDLE") return;
        const timer = setTimeout(() => {
            if (!sttRef.current) startListening();
        }, 350);
        return () => clearTimeout(timer);
    }, [autoMic, androidTextInputOnly, readyForVoice, callState, startListening]);

    useEffect(() => {
        if (!autoMic || !readyForVoice || !listenTurn || micError) return;
        const controller = new AbortController();
        captureRef.current = controller;
        const { signal } = controller;
        const current = () => !signal.aborted && captureRef.current === controller
            && (stateRef.current === "IDLE" || stateRef.current === "USER_SPEAKING");
        function reset() {
            stateRef.current = "IDLE";
            setCallState("IDLE");
        }
        setMicStatus("正在开启麦克风…");
        const timer = setTimeout(async () => {
            while (current()) {
                let language = languagesRef.current.input;
                try {
                    const blob = await listenForUtterance(signal, () => {
                        if (current()) setMicStatus(`正在听 · 停顿 ${prefsRef.current.pauseMs/1000} 秒自动发送`);
                    }, () => {
                        if (!current()) return;
                        language = languagesRef.current.input;
                        lastUserActivityRef.current = Date.now();
                        autoChatDeadlineRef.current = 0;
                        stateRef.current = "USER_SPEAKING";
                        setCallState("USER_SPEAKING");
                        setMicStatus("正在收音 · 停顿后自动发送");
                    }, prefsRef.current.pauseMs);
                    if (!current()) return;
                    setMicStatus("正在识别…");
                    transcribingRef.current = true;
                    let result;
                    try { result = await transcribeBoundRecordingDetail(blob, signal, session.contactId, "chat", language); }
                    finally { transcribingRef.current = false; }
                    if (!current()) return;
                    if (!result.text.trim() && !result.voiceHint) { reset(); continue; }
                    setMicStatus("");
                    void runTurnRef.current(result.text.trim(), result.voiceHint);
                    return;
                } catch (error) {
                    if (!current()) return;
                    reset();
                    if (error instanceof Error && error.message === "未识别到文字") continue;
                    setMicError(error instanceof Error && error.name === "NotAllowedError" ? "请允许麦克风权限"
                        : error instanceof Error ? error.message : "麦克风启动失败");
                    return;
                }
            }
        }, 220);
        return () => {
            clearTimeout(timer);
            if (!transcribingRef.current) {
                controller.abort();
                if (captureRef.current === controller) captureRef.current = null;
            }
        };
    }, [autoMic, readyForVoice, listenTurn, session.contactId, micError]);

    const handleInputModeToggle = useCallback(() => {
        if (androidTextInputOnly) {
            { const stt = sttRef.current; sttRef.current = null; stt?.abort(); }
            setInterimText("");
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
            setInputMode("text");
            return;
        }
        captureRef.current?.abort();
        setMicError("");
        if (inputMode === "voice") {
            { const stt = sttRef.current; sttRef.current = null; stt?.abort(); }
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

    // 输入框左侧的"重回"键：不发送新内容，直接让对方基于当前上下文重新回复一次
    const handleRegenerate = useCallback(() => {
        if (callState !== "IDLE") return;
        { const stt = sttRef.current; sttRef.current = null; stt?.abort(); }
        runConversationTurn();
    }, [callState, runConversationTurn]);

    // ── Hangup ──────────────────────────────────────

    const handleHangup = useCallback(() => {
        captureRef.current?.abort();
        // 挂断时收掉原生浮窗（安卓壳里）
        stopShellCallOverlay();
        stateRef.current = "ENDED";
        callTurnRef.current?.abort();
        setCallState("ENDED");

        // Stop any ongoing STT
        { const stt = sttRef.current; sttRef.current = null; stt?.abort(); }

        // Stop any ongoing audio playback
        if (audioAbortRef.current) {
            audioAbortRef.current();
            audioAbortRef.current = null;
        }

        // Stop browser TTS
        if (window.speechSynthesis) {
            window.speechSynthesis.cancel();
        }

        const endMsg = pushChatMessage({
            sessionId: session.id,
            role: "user",
            content: `语音通话已结束`,
            mediaData: { callDuration: formatTime(callDuration) },
            origin: "call",
        });
        messagesRef.current = [...messagesRef.current, endMsg];
        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: session.id } }));

        // Delay then close
        setTimeout(() => onEnd(), 1500);
    }, [session.id, callDuration, onEnd]);

    // 保持 ref 指向最新的 handleHangup（原生浮窗的挂断事件要调到它）
    useEffect(() => { hangupRef.current = handleHangup; }, [handleHangup]);

    // ── 待发送队列 ──
    //
    // 角色正在说话/思考时不能立刻发新消息（会打断当前一轮）。从前是「忙就丢掉」，
    // 从浮窗回复条发消息时因此常常空发——字收了、条收了，消息却没了。
    // 改为排队：空闲了自动补发。必须放在 runConversationTurn 之后。


    // ── 字幕操作：重听 / 编辑 / 删除 / 重新生成 ──────
    //
    // 四项都要落到真实聊天记录上（字幕带着 messageIds），不是只改屏幕上那行字：
    // 只改屏幕会被下次重渲染覆盖，只改记录则通话页与聊天页对不上。

    /**
     * 清掉若干消息上的原音留档。
     *
     * 消息被编辑 / 删除 / 重新生成后，留档的音频与屏幕上的文字已经对不上，继续留着
     * 只会让人点开听到另一句话。内存缓存原本就会 .delete，落库的引用同样要清。
     */
    const releaseAudioRefs = useCallback((messageIds: string[] | undefined) => {
        for (const id of messageIds ?? []) {
            const msg = messagesRef.current.find(item => item.id === id);
            const ref = msg?.mediaData?.callAudioRef;
            if (!ref) continue;
            void releaseCallAudioRef(ref);
            updateChatMessage(id, { mediaData: { ...msg.mediaData, callAudioRef: undefined } });
        }
    }, []);

    /** 重听一句。优先放缓存，没有就现场合成；合成结果缓存起来，避免重复烧 TTS 额度。 */
    const handleReplaySubtitle = useCallback(async (sub: SubtitleEntry) => {
        const { text: spokenText, route: replayRoute, near: replayNear, points: replayPoints } = takeRouteTag((sub.speechText || sub.text).trim());
        const text = stripActionsForSpeech(stripBilingualForSpeech(cleanCallControls(spokenText)), true);
        if (!text) return;
        // 先掐掉正在播的那句，否则两句叠在一起听不清
        if (audioAbortRef.current) { audioAbortRef.current(); audioAbortRef.current = null; }
        const cached = audioCacheRef.current.get(sub.id);
        const voiceConfig = cached ? null : resolveVoiceConfig(session.contactId);
        if (!cached && !voiceConfig) return;
        captureRef.current?.abort();
        setReplayingId(sub.id);
        try {
            let blob: Blob | Blob[] | null = cached ?? null;
            if (!blob && voiceConfig) {
                blob = await synthesizeSpeech(text, voiceConfig);
                if (blob) cacheAudio(sub.id, blob);
            }
            if (!blob) return;
            if (stateRef.current === "ENDED") return;
            const { promise, abort } = playCallAudioClips(Array.isArray(blob) ? blob : [blob], clip => playCallAudio(clip, replayRoute, replayNear, sub.spatialRoute?.length ? sub.spatialRoute : replayPoints));
            audioAbortRef.current = abort;
            await promise;
            audioAbortRef.current = null;
        } catch (e) {
            console.warn("[VoiceCall] replay failed:", e);
        } finally {
            setReplayingId((current) => (current === sub.id ? null : current));
        }
    }, [session.contactId, playCallAudio]);

    /**
     * 重生成这一句的语音：丢掉缓存，重新合成再放一遍。
     *
     * 和「重听」的区别只在于**不信缓存**——重听是「我刚才没听清」，
     * 重生成是「这句念得不好听」。合成失败时缓存本来就不会写，所以
     * 这条路同时也是「上次哑了、现在再试一次」。
     */
    const handleRegenerateVoice = useCallback(async (sub: SubtitleEntry) => {
        if (audioAbortRef.current) { audioAbortRef.current(); audioAbortRef.current = null; }
        audioCacheRef.current.delete(sub.id);
        await handleReplaySubtitle(sub);
    }, [handleReplaySubtitle]);
    /** 编辑一句：改写真实记录 + 同步字幕文本，并作废这句的音频缓存。 */
    const handleEditSubtitle = useCallback((sub: SubtitleEntry, next: string) => {
        releaseAudioRefs(sub.messageIds);
        const ids = sub.messageIds ?? [];
        if (ids.length > 0) updateChatMessage(ids[0], { content: next });
        setSubtitles(prev => prev.map(item => item.id === sub.id
            ? { ...item, text: next, speechText: item.role === "assistant" ? next : undefined }
            : item));
        audioCacheRef.current.delete(sub.id);
        messagesRef.current = loadChatMessages(session.id);
    }, [session.id]);

    /** 删除一句：先删真实记录，再摘掉字幕。 */
    const handleDeleteSubtitle = useCallback((sub: SubtitleEntry) => {
        releaseAudioRefs(sub.messageIds);
        for (const id of sub.messageIds ?? []) deleteChatMessage(id);
        setSubtitles(prev => prev.filter(item => item.id !== sub.id));
        audioCacheRef.current.delete(sub.id);
        messagesRef.current = loadChatMessages(session.id);
    }, [session.id]);

    /**
     * 重新生成一句：删掉这句对应的记录，再让角色基于当前上下文重说一轮。
     *
     * 只在空闲时可用——正在生成或说话时重开会打断在途的一轮，状态机会乱。
     * 界面侧也只对「最后一条角色字幕」开放：它要删掉这句之后的记录，
     * 对中间句开放会把用户后面说的话一起级联删掉。
     */
    const handleRegenerateSubtitle = useCallback((sub: SubtitleEntry) => {
        if (stateRef.current !== "IDLE") return;
        releaseAudioRefs(sub.messageIds);
        for (const id of sub.messageIds ?? []) deleteChatMessage(id);
        setSubtitles(prev => prev.filter(item => item.id !== sub.id));
        audioCacheRef.current.delete(sub.id);
        // 先同步内存上下文再重开，否则角色会看见刚被删掉的那句
        messagesRef.current = loadChatMessages(session.id);
        void runConversationTurn();
    }, [session.id, runConversationTurn]);

    // ── 接入原生浮窗 ──
    //
    // 必须放在 handleHangup / runConversationTurn 定义之后：下面这个钩子的
    // 参数直接引用它们，位置提前会撞上 const 的暂时性死区，渲染即抛错。
    const latestLine = preferences.subtitles ? subtitles.slice().reverse().find(item => item.role === "assistant") : undefined;
    const caption = latestLine?.text || "";
    const overlayAvatar = resolveChatCharacterAvatar(character) || null;
    const shellOverlay = useShellCallOverlay({
        onShot: async (valid, showShellCallScreenshotResult) => {
            const notify = (text: string) => {
                showShellCallScreenshotResult(text);
                sendShellNotification("通话截图", text, null, null);
            };
            const current = () => valid() && stateRef.current !== "ENDED" && stateRef.current !== "CONNECTING" &&
                loadChatSessions().some(item => item.id === session.id && !item.isGroup && item.contactId === session.contactId);
            try {
                if (!current()) return;
                const shot = await captureAndStoreScreenshot({ silent: true });
                if (!shot.ok) { notify(shot.reason); return; }
                if (!current()) { notify("通话已变化，截图未发送"); return; }
                const image = pushChatMessage({ sessionId: session.id, role: "user", content: "", origin: "call",
                    mediaType: "image", mediaUrl: shot.record.ref, mediaData: { screenshotShot: true, label: "通话中分享的截图" } });
                messagesRef.current = [...messagesRef.current, image];
                window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: session.id } }));
                const status = replyQueue.submit("", "用户刚分享了屏幕截图，请根据实际收到的图片自然回应，看不到时请直说。");
                notify(status === "rejected" ? "截图已加入会话，未能请求回复"
                    : status === "queued" ? "截图已加入与" + displayName + "的通话，正在排队等待回复"
                    : "截图已加入与" + displayName + "的通话");
            } catch { notify("截图处理失败，请检查会话记录"); }
        },
        caption,
        captionId: latestLine?.id,
        active: callState !== "CONNECTING" && callState !== "ENDED",
        label: "",
        name: displayName,
        characterId: character.id,
        avatar: overlayAvatar,
        // 墙钟推算而不是直接读 callDurationRef：页面在后台被系统冻结时，
        // 那个 state 的镜像会停在旧值，回灌给原生反而把浮窗时长往回拽。
        getDuration: () => Math.max(
            callDurationRef.current,
            callStartRef.current ? Math.floor((Date.now() - callStartRef.current) / 1000) : 0,
        ),
        // 浮窗里发来的消息一律进队列：忙时排队、空闲时自动补发，不再静默丢弃
        onReply: (text, hint) => { replyQueue.submit(text, hint); },
        onHangup: () => hangupRef.current(),
        onRestore,
        onTick: (seconds) => {
            // 原生计时校准：只前进、不后退。
            // 网页在后台被冻结时计时会落后，以原生为准把基准推上去；
            // 反过来（原生更小）一律忽略，否则时长来回跳，
            // 挂断时写进聊天记录的时长也跟着乱。
            if (seconds > callDurationRef.current) {
                callStartRef.current = Date.now() - seconds * 1000;
                callDurationRef.current = seconds;
                setCallDuration(seconds);
            }
        },
        // 待发条数同步给原生浮窗角标：切到别的 App 后队列看不见，
        // 这是唯一能告诉用户「话还排着、没丢」的地方。
        pendingCount: replyQueue.pending,
    });

    // 浮窗权限未开时的引导条（钩子里给标记，这里管自动消失）
    useEffect(() => {
        if (!shellOverlay.showPermissionHint) return;
        const done = () => shellOverlay.dismissPermissionHint();
        const timer = window.setTimeout(done, 12000);
        return () => window.clearTimeout(timer);
    }, [shellOverlay.showPermissionHint]);

    // ── 自动搭话按钮的拖动（指针事件；拖过就不触发开关） ──
    const handleAutoChatPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
        // 点在展开的面板内部（勾选框、数字框）时不拖动
        if ((event.target as HTMLElement).closest("[data-auto-chat-panel]")) return;
        const box = autoChatBoxRef.current;
        if (!box) return;
        const rect = box.getBoundingClientRect();
        event.currentTarget.setPointerCapture(event.pointerId);
        autoChatDragRef.current = {
            id: event.pointerId,
            sx: event.clientX,
            sy: event.clientY,
            ox: rect.left,
            oy: rect.top,
            moved: false,
        };
    }, []);

    const handleAutoChatPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
        const drag = autoChatDragRef.current;
        if (!drag || drag.id !== event.pointerId) return;
        const dx = event.clientX - drag.sx;
        const dy = event.clientY - drag.sy;
        if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
        if (!drag.moved) return;
        const width = autoChatBoxRef.current?.offsetWidth ?? 120;
        const maxX = Math.max(0, window.innerWidth - width);
        setAutoChatPos({
            x: Math.min(Math.max(0, drag.ox + dx), maxX),
            y: Math.max(0, drag.oy + dy),
        });
    }, []);

    const handleAutoChatPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
        const drag = autoChatDragRef.current;
        if (!drag || drag.id !== event.pointerId) return;
        autoChatDragRef.current = null;
        if (!drag.moved) {
            // 没移动 = 轻点：开合面板
            setShowAutoChatPanel(v => !v);
            return;
        }
        try {
            window.localStorage.setItem(AUTO_CHAT_POS_KEY, JSON.stringify(autoChatPos));
        } catch {
            /* 存不下就算了，不影响这次拖动 */
        }
    }, [autoChatPos]);

    // ── Render ──────────────────────────────────────

    if (minimized) {
        return (
            <CallMiniWindow
                characterId={session.contactId}
                imageUrl={overlayAvatar}
                caption={caption}
                activeCaption={caption}
                captionId={latestLine?.id}
                title={displayName}
                meta={[]}
                ariaLabel={`返回与${displayName}的语音通话`}
                onRestore={onRestore}
                // 长按小窗就地回复，不必先跳回通话界面
                onReply={(text, hint) => replyQueue.submit(text, hint) !== "rejected"}
                pendingCount={replyQueue.pending}
            />
        );
    }

    return (
        <div
            className="voice-private call-voice-modern absolute inset-0 z-[100] flex flex-col text-white overflow-hidden call-bg-default call-keyboard-shift"
            style={bgImageResolved ? { ...keyboardOffsetStyle, background: `url(${bgImageResolved}) center/cover no-repeat` } : keyboardOffsetStyle}
        >
            {/* Dark overlay for readability */}
            <div
                className="call-overlay absolute inset-0 z-0"
                {...(bgImageResolved ? { "data-has-image": "" } : {})}
            />

            <CallVolumeControl />

            {/* 浮窗权限未开：切出去时给一条引导（只在壳里、且确实触发过时出现） */}
            {shellOverlay.showPermissionHint && isShellEnvironment() && (
                <div
                    role="button"
                    onClick={() => { shellOverlay.requestPermission(); shellOverlay.dismissPermissionHint(); }}
                    style={{
                        position: "absolute", top: 100, left: 12, right: 12, zIndex: 40,
                        padding: "9px 12px", borderRadius: 12,
                        background: "rgba(20,20,26,0.88)", backdropFilter: "blur(10px)",
                        color: "#fff", fontSize: 12, lineHeight: 1.5, cursor: "pointer",
                        boxShadow: "0 6px 20px rgba(0,0,0,0.35)",
                    }}
                >
                    切到其他 App 时会挂一个通话浮窗。首次使用需开启「显示在其他应用上层」权限，点这里去开。
                </div>
            )}

            {onMinimize && callState !== "ENDED" && (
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

            {showThoughts && <div className="call-thought-backdrop" onClick={() => setShowThoughts(false)}>
                <section className="call-thought-page" role="dialog" aria-modal="true" aria-label="角色心声" onClick={event => event.stopPropagation()}>
                    <header><h2>{displayName}的心声</h2><button type="button" aria-label="关闭心声" autoFocus onClick={() => setShowThoughts(false)}>关闭</button></header>
                    <p className="call-thought-caption">没有说出口的话，仅在这里查看</p>
                    <div className="call-thought-list">{thoughts.length ? [...thoughts].reverse().map(thought => <article key={thought.id}>{thought.text}</article>) : <p>这次通话暂时还没有心声。</p>}</div>
                </section>
            </div>}
            {showSettings && <CallSettingsPanel value={preferences} onChange={updatePreferences} auto={autoChatConfig} onAuto={value=>{ const next=saveCallAutoChatConfig(value); autoChatConfigRef.current=next; setAutoChatConfig(next); if (autoChatDeadlineRef.current) autoChatDeadlineRef.current = callDeadline(next, lastSchedule.current.delay, lastSchedule.current.at); }} close={()=>setShowSettings(false)}/>}
            <button className="call-settings-open" onClick={()=>setShowSettings(true)} aria-label="通话设置">⚙</button>

            {/* Content wrapper — force white text so themes don't override call UI */}
            <div className="voicecall-controls gcall-body voice-solo">
                {/* Center: Avatar + connecting ring */}
                <div className="voice-profile flex justify-center items-center">
                    <div className="relative flex items-center justify-center">
                        <button
                            type="button"
                            aria-label="查看角色心声"
                            onClick={() => setShowThoughts(true)}
                            className="voicecall-avatar"
                            {...(callState === "AI_SPEAKING" ? { "data-speaking": "" } : {})}
                        >
                            {resolveChatCharacterAvatar(character) ? (
                                <img
                                    src={resolveChatCharacterAvatar(character)}
                                    alt={displayName}
                                    className="w-full h-full object-cover"
                                />
                            ) : (
                                <span className="ts-48 text-[var(--c-icon)]">
                                    {character.name?.[0] || "?"}
                                </span>
                            )}
                        </button>
                        {callState === "CONNECTING" && (
                            <>
                                <div
                                    className="absolute w-[160px] h-[160px] rounded-full pointer-events-none"
                                    style={{
                                        border: "2px solid rgba(255,255,255,0.2)",
                                        animation: "voicecall-ring 1.5s ease-out infinite",
                                    }}
                                />
                                <div
                                    className="absolute w-[160px] h-[160px] rounded-full pointer-events-none"
                                    style={{
                                        border: "2px solid rgba(255,255,255,0.2)",
                                        animation: "voicecall-ring 1.5s ease-out infinite 0.5s",
                                    }}
                                />
                            </>
                        )}
                    </div>
                </div>

                {/* Name and call status */}
                <div className="gcall-topbar">
                    <div className="gcall-topbar-title">
                        {displayName}
                    </div>
                    <div
                        className="gcall-topbar-sub"
                        {...(callState === "CONNECTING" || callState === "PROCESSING" ? { "data-anim": "" } : {})}
                    >
                        {callState !== "CONNECTING" && callState !== "ENDED" ? `${formatTime(callDuration)} · ` : ""}
                        {stateLabel()}
                    </div>
                    <div className="voice-call-pending-slot" aria-live="polite">
                        {replyQueue.pending > 0 && (
                            <div className="voice-call-pending">
                                对方说完就发 · 还有 {replyQueue.pending} 条
                            </div>
                        )}
                    </div>
                </div>

                {/* Subtitle area — top fade via mask */}
                <div
                    ref={subtitleScrollRef}
                    className="voicecall-subtitle-mask flex-1 min-h-0 overflow-auto px-5 py-[10px] flex flex-col gap-2 relative"
                    {...(inputMode === "text" && callState !== "CONNECTING" && callState !== "ENDED" ? { "data-text-input": "" } : {})}
                >
                    {!preferences.subtitles && (
                    <div role="status" style={{ padding: "8px 12px", textAlign: "center", fontSize: 13, color: "#fff", background: "#ffffff18", borderRadius: 12 }}>
                        角色字幕已关闭，通话记录不会因此删除。
                        <button type="button" style={{ marginLeft: 8, textDecoration: "underline" }} onClick={() => updatePreferences({ ...prefsRef.current, subtitles: true })}>显示角色字幕</button>
                    </div>
                )}
                {subtitles.map((sub, index) => {
                        if (sub.role === "user" || !preferences.subtitles) return null;
                        if (sub.text.startsWith("[内心] ")) return null;
                        const isAssistant = sub.role === "assistant";
                        // 「重新生成」只给最后一条角色字幕：它要删掉这句及之后的记录重说，
                        // 对中间句开放会把用户后面说的话一起级联删掉。
                        const isLastAssistant = isAssistant
                            && !subtitles.slice(index + 1).some(item => item.role === "assistant");
                        const actions: CallSubtitleAction[] = [];
                        if (isLastAssistant) {
                            actions.push({
                                key: "regenerate",
                                label: "重新生成这一句",
                                onSelect: () => handleRegenerateSubtitle(sub),
                            });
                        }
                        if (isAssistant) {
                            actions.push({
                                key: "respeak",
                                label: "重新生成语音",
                                onSelect: () => { void handleRegenerateVoice(sub); },
                            });
                        }
                        actions.push({
                            key: "delete",
                            label: "删除这一句",
                            danger: true,
                            onSelect: () => handleDeleteSubtitle(sub),
                        });
                        return (
                            <div key={sub.id} className="voice-caption-row">
                                <CallSubtitleItem
                                    role={sub.role}
                                    text={sub.text}
                                    bilingualClassName="call-subtitle-bilingual"
                                    defaultExpanded={session.collapseBilingualTranslation !== false ? false : true}
                                    onReplay={isAssistant ? () => { void handleReplaySubtitle(sub); } : undefined}
                                    replaying={replayingId === sub.id}
                                    actions={actions}
                                    onEditSubmit={(next) => handleEditSubtitle(sub, next)}
                                />
                            </div>
                        );
                    })}

                    {/* Interim STT text */}
                    {interimText && callState === "USER_SPEAKING" && (
                        <div className="voice-caption-row" data-interim="">
                            {interimText}
                        </div>
                    )}
                </div>

                {inputMode === "text" && callState !== "CONNECTING" && callState !== "ENDED" && (
                    <form
                        className="call-text-input-panel voicecall-text-input-panel call-text-input-row"
                        onSubmit={(e) => {
                            e.preventDefault();
                            handleTextSubmit();
                        }}
                    >
                        <button
                            type="button"
                            onClick={handleRegenerate}
                            className="call-regenerate-btn"
                            disabled={callState !== "IDLE"}
                            aria-label="让对方重新回复"
                            title="让对方重新回复"
                        >
                            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M23 4v6h-6" />
                                <path d="M1 20v-6h6" />
                                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                            </svg>
                        </button>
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
                )}

                {autoMic && inputMode === "voice" && listenTurn && (
                    <div className="text-center ts-12 px-5" role="status">
                        {isMuted ? "麦克风已静音" : replayingId ? "重听中，收音已暂停" : micError ? (
                            <button onClick={() => setMicError("")}>{micError} · 点此重试</button>
                        ) : micStatus}
                    </div>
                )}

                <div className="voice-call-actions-wrap">
                    {callState === "USER_SPEAKING" && inputMode === "voice" && !isMuted && micStatus !== "正在识别…" && (
                        <div className="voice-user-speaking-wave" role="status" aria-label="正在聆听你说话">
                            {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24].map((bar) => (
                                <i key={bar} style={{ ["--wave-index" as string]: bar } as React.CSSProperties} />
                            ))}
                        </div>
                        )}
                    {callState === "CONNECTING" && initiator === "character" ? (
                        <div className="voice-call-actions" role="group" aria-label="来电操作">
                            <div className="voice-call-action voice-call-action-end"><button type="button" className="voice-call-control" aria-label="拒接" onClick={handleHangup}><svg style={{transform: "rotate(135deg)"}} width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.96.36 1.9.7 2.79a2 2 0 0 1-.45 2.11L8.09 9.89a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.89.34 1.83.58 2.79.7A2 2 0 0 1 22 16.92z"/></svg></button><span>拒接</span></div>
                            <div className="voice-call-action"><button type="button" className="voice-call-control" style={{background: "#07c160", color: "white"}} aria-label="接听" onClick={() => { if (stateRef.current !== "CONNECTING") return; stateRef.current = "IDLE"; setCallState("IDLE"); onConnect?.(); }}><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.96.36 1.9.7 2.79a2 2 0 0 1-.45 2.11L8.09 9.89a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.89.34 1.83.58 2.79.7A2 2 0 0 1 22 16.92z"/></svg></button><span>接听</span></div>
                        </div>
                    ) : <div className="voice-call-actions" role="group" aria-label="通话控制">
                    <div className="voice-call-action"><button type="button" className={"voice-call-control" + (isMuted ? " is-active" : "")} aria-pressed={isMuted} aria-label={isMuted ? "取消静音" : "静音"} onClick={() => { captureRef.current?.abort(); setIsMuted(!isMuted); }}><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4m-4 0h8"/>{isMuted && <path d="m3 3 18 18"/>}</svg></button><span>{isMuted ? "已静音" : "静音"}</span></div>
                    <div className="voice-call-action voice-call-action-end"><button type="button" className="voice-call-control" aria-label="挂断" onClick={handleHangup}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7c-4.4 0-8.4 1.7-11.5 4.5a1.5 1.5 0 0 0 0 2.2l2.3 2.3a1.5 1.5 0 0 0 2.1 0l2.4-2.4a1.5 1.5 0 0 0 .4-1.1v-2a15.6 15.6 0 0 1 8.6 0v2c0 .4.2.8.4 1.1l2.4 2.4a1.5 1.5 0 0 0 2.1 0l2.3-2.3a1.5 1.5 0 0 0 0-2.2A17 17 0 0 0 12 7Z"/></svg></button><span>挂断</span></div>
                    <div className="voice-call-action"><button type="button" className={"voice-call-control" + (inputMode === "text" ? " is-active" : "")} aria-pressed={inputMode === "text"} aria-label={inputMode === "text" ? "切换语音输入" : "切换文字输入"} onClick={handleInputModeToggle}>{inputMode === "text" ? <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4m-4 0h8"/></svg> : <span className="voice-call-aa" aria-hidden="true">Aa</span>}</button><span>{inputMode === "text" ? "语音输入" : "文字输入"}</span></div>
                    </div>}
                </div>
            </div>

            {!androidTextInputOnly && showSttWarning && (
                <CallSttWarningDialog
                    onClose={() => setShowSttWarning(false)}
                    onNeverShow={handleNeverShowSttWarning}
                />
            )}

        </div>
    );
}

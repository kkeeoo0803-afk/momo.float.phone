"use client";
import { correctRecognition } from '@/lib/stt-corrections';

import { useCallback, useEffect, useRef, useState } from "react";
import { createSTTSession, type STTSession } from "@/lib/stt-service";
import { startCallRecording, type ActiveCallRecording } from "@/lib/hold-recording";
import { transcribeBoundRecordingDetail } from "@/lib/stt-cloud";

export type HoldToTalkRecState = "idle" | "starting" | "recording" | "transcribing";
export type HoldToTalkOptions = {
    characterId?: string;
    appId?: string;
    voiceMessage?: boolean;
    language?: "zh" | "en";
    liveDraft?: boolean;
    canStart: () => boolean;
    onRecordingStart?: () => void;
    onTranscribeStart?: () => void;
    callAudio?: boolean;
    allowSoundOnly?: boolean;
    onTranscript: (text: string, audio?: string, hint?: string) => void;
    onUnrecognized?: (audio: string) => void;
    onError?: (message: string) => void;
};

type Press = {
    id: number;
    controller: AbortController;
    live?: STTSession;
    recording?: ActiveCallRecording;
    startedAt: number;
    released: boolean;
    options: HoldToTalkOptions;
};

function dataUrl(blob: Blob, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        const abort = () => reader.abort();
        signal.addEventListener("abort", abort, { once: true });
        reader.onloadend = () => {
            signal.removeEventListener("abort", abort);
            if (typeof reader.result === "string") resolve(reader.result);
            else reject(new Error("录音读取失败，请重录"));
        };
        reader.readAsDataURL(blob);
    });
}

export function useHoldToTalk(options: HoldToTalkOptions) {
    const [recState, setRecState] = useState<HoldToTalkRecState>("idle");
    const [error, setError] = useState("");
    const [partial, setPartial] = useState("");
    const useRecorder = useRef(false);
    const current = useRef<Press | null>(null);
    const cancel = useCallback((reason = "") => {
        const press = current.current;
        current.current = null;
        press?.controller.abort();
        setRecState("idle");
        setPartial("");
        setError(reason);
        if (press && reason) press.options.onError?.(reason);
    }, []);
    useEffect(() => {
        const hide = () => { if (current.current) cancel("录音已取消"); };
        const visibility = () => { if (document.hidden) hide(); };
        document.addEventListener("visibilitychange", visibility);
        window.addEventListener("pagehide", hide);
        return () => {
            document.removeEventListener("visibilitychange", visibility);
            window.removeEventListener("pagehide", hide);
            const press = current.current;
            current.current = null;
            press?.controller.abort();
        };
    }, [cancel]);

    async function start(id: number) {
        if (current.current || !options.canStart()) return;
        const press: Press = { id, controller: new AbortController(), startedAt: 0, released: false, options: { ...options } };
        current.current = press;
        setError("");
        setRecState("starting");
        try {
            if (options.liveDraft && !useRecorder.current) {
                let last = "";
                const complete = (text: string) => {
                    if (current.current !== press) return;
                    text = correctRecognition(text);
                    cancel(text.trim() ? "" : "没听清，请重试");
                    if (text.trim()) press.options.onTranscript(text.trim());
                };
                const session = createSTTSession({
                    onInterim: text => { if (current.current === press) setPartial(last = text); },
                    onFinal: complete, onEnd: () => complete(last), onNoSpeech: () => complete(last),
                    onError: () => {
                        if (current.current !== press) return;
                        useRecorder.current = true;
                        if (last) complete(last);
                        else cancel("实时识别不可用，再按住可录音转写");
                    },
                }, options.language === "en" ? "en-US" : "zh-CN");
                if (session.isSupported) {
                    press.live = session;
                    const timeout = window.setTimeout(() => complete(last), 60000);
                    press.controller.signal.addEventListener("abort", () => { window.clearTimeout(timeout); session.abort(); });
                    setRecState("recording");
                    session.start();
                    return;
                }
            }
            const recording = await startCallRecording({
                signal: press.controller.signal, voiceMessage: options.voiceMessage,
                onFailure: message => { if (current.current === press) cancel(message); },
            });
            if (current.current !== press) { recording.cancel(); return; }
            if (!options.canStart()) { cancel(); return; }
            press.recording = recording;
            press.startedAt = performance.now();
            setRecState("recording");
            options.onRecordingStart?.();
        } catch (e) {
            if (current.current === press) cancel(e instanceof Error ? e.message : "麦克风启动失败");
        }
    }

    async function release(id: number) {
        const press = current.current;
        if (!press || press.id !== id || press.released) return;
        press.released = true;
        if (press.live) {
            setRecState("transcribing");
            const timeout = window.setTimeout(() => { if (current.current === press) cancel("识别超时"); }, 5000);
            press.controller.signal.addEventListener("abort", () => window.clearTimeout(timeout));
            press.live.stop();
            return;
        }
        if (!press.recording || performance.now() - press.startedAt < 400) {
            cancel("请按住，等录音开始后说完再松开");
            return;
        }
        const { options, controller: { signal } } = press;
        setRecState("transcribing");
        options.onTranscribeStart?.();
        let audio: string | undefined;
        try {
            const blob = await press.recording.stop();
            if (signal.aborted) return;
            if (!blob?.size) throw new Error("录音为空，请重录");
            audio = options.voiceMessage ? await dataUrl(blob, signal) : undefined;
            if (signal.aborted) return;
            const {text, voiceHint} = await transcribeBoundRecordingDetail(blob, signal, options.characterId, options.appId, options.language);
            if (!text && !(options.callAudio && options.allowSoundOnly !== false)) throw new Error("未识别到文字");
            if (signal.aborted || current.current !== press) return;
            current.current = null;
            setRecState("idle");
            options.onTranscript(text, audio, options.callAudio ? voiceHint : undefined);
        } catch (e) {
            if (current.current !== press) return;
            if (audio) options.onUnrecognized?.(audio);
            cancel(e instanceof Error ? e.message : "转写失败");
        }
    }
    function interrupted(e: React.PointerEvent) {
        const press = current.current;
        if (press && press.id === e.pointerId && !press.released) cancel("录音已取消");
    }
    return {
        partial, recState, error, cancel,
        pressHandlers: {
            onPointerDown(e: React.PointerEvent) {
                if (e.button !== 0 || !e.isPrimary || current.current) return;
                e.preventDefault();
                try { e.currentTarget.setPointerCapture(e.pointerId); } catch { return; }
                void start(e.pointerId);
            },
            onPointerUp(e: React.PointerEvent) { e.preventDefault(); void release(e.pointerId); },
            onPointerCancel: interrupted,
            onLostPointerCapture: interrupted,
            onContextMenu(e: React.MouseEvent) { e.preventDefault(); },
        },
    };
}
export type HoldToTalkHandle = ReturnType<typeof useHoldToTalk>;

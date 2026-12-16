"use client";

// 原生浮窗「按住说话」的网页半边。
//
// 背景：浮窗的回复条以前自己开系统 SpeechRecognizer，识别完直接把文字塞进输入框
// 再自动发送。那等于完全绕开用户在网页里配置的识别方案（硅基流动 / OpenAI），
// 也绕开了「挂着语音后台、按住说话、松手转写」这一整套体验。
//
// 现在的分工：
//   · 原生只负责录一段 m4a（它有 microphone 类型的前台服务，后台也能开麦）；
//   · 音频经 ShellBus 的 dictate 事件送到这里，按「语音转文字」绑定使用已选服务转写；
//   · 转写结果交回原生，原生校验录音 ID 后通过 reply 事件自动发送。

import { transcribeBoundRecording, transcribeBoundRecordingDetail } from "@/lib/stt-cloud";

type ShellDictationBridge = {
    finishOverlayTranscript?: (id: string, text: string, error: string) => boolean;
    /** 把文字回填到浮窗回复条（空串 = 让原生提示「没听清」）。老壳没有这个方法。 */
    setOverlayReplyDraft?: (text: string) => boolean;
    setOverlayReplyError?: (message: string) => boolean;
};

function shellBridge(): ShellDictationBridge | null {
    if (typeof window === "undefined") return null;
    const candidate = (window as unknown as { AndroidShell?: ShellDictationBridge }).AndroidShell;
    return candidate && typeof candidate === "object" ? candidate : null;
}

/** 壳是否支持「语音结果回填」（装了新 APK 才是 true） */
export function supportsOverlayDictation(): boolean {
    const bridge = shellBridge();
    return !!bridge && typeof bridge.setOverlayReplyDraft === "function";
}

function decodeBase64(base64: string): Uint8Array | null {
    try {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return bytes;
    } catch {
        return null;
    }
}

/** 回填到浮窗输入框；空串交给原生提示「没听清，再说一次」。 */
export function submitOverlayReplyDraft(text: string): void {
    try {
        shellBridge()?.setOverlayReplyDraft?.(text);
    } catch {
        /* 老壳没有这个方法：静默忽略，用户仍可手打 */
    }
}

export async function transcribeOverlayAudio(base64: string, mime: string, signal: AbortSignal, characterId?: string) {
    const bytes = decodeBase64(base64);
    if (!bytes?.length) throw new Error("浮窗录音数据无效，请重新录音");
    const blob = new Blob([bytes as BlobPart], { type: mime || "audio/mp4" });
    return transcribeBoundRecording(blob, signal, characterId);
}

export async function transcribeOverlayAudioDetail(base64: string, mime: string, signal: AbortSignal, characterId?: string) {
    const bytes = decodeBase64(base64);
    if (!bytes?.length) throw new Error("浮窗录音数据无效，请重新录音");
    const blob = new Blob([bytes as BlobPart], { type: mime || "audio/mp4" });
    return transcribeBoundRecordingDetail(blob, signal, characterId);
}

export function finishOverlayTranscript(id: string | undefined, text: string, error = "") {
    const bridge = shellBridge();
    if (id && bridge?.finishOverlayTranscript) {
        try { bridge.finishOverlayTranscript(id, text, error); } catch { /* closed */ }
    } else if (error) submitOverlayReplyError(error);
    else submitOverlayReplyDraft(text);
}

export function submitOverlayReplyError(message: string): void {
    const bridge = shellBridge();
    try {
        if (bridge?.setOverlayReplyError) bridge.setOverlayReplyError(message);
        else submitOverlayReplyDraft("");
    } catch { /* bridge unavailable after call ends */ }
}

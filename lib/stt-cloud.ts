import { correctRecognition } from '@/lib/stt-corrections';
import { transcribeVoiceDetail } from './stt-remote';
// lib/stt-cloud.ts — 云端语音识别（按住说话）
//
// 非 iOS 设备的通话不再依赖浏览器 Web Speech API（国内安卓基本不可用，且持续
// 开麦会把整页音频会话钉在通话模式）。改为微信式按住说话：按住用 MediaRecorder
// 录一段音，松手后发给 OpenAI 兼容的 /audio/transcriptions 转文字。麦克风只在
// 按住的几秒内打开，松手立刻释放，不再有音频会话残留问题。
// iOS 保持原有 Web Speech 免提方案（见 tts-service.ts 的会话说明）。

import { loadBindingConfig, loadVoiceConfigs, resolveBinding } from "./settings-storage";
import type { VoiceApiConfig } from "./settings-types";

export type CloudSttConfig = {
    baseUrl: string;
    apiKey: string;
    model: string;
};

const DEFAULT_STT_MODEL = "whisper-1";
// 硅基流动：/audio/transcriptions 与 OpenAI 同格式（multipart，回 {text}），
// 所以只当成「另一种接口地址 + 另一种默认模型」，请求代码完全复用。
const SILICONFLOW_BASE_URL = "https://api.siliconflow.cn/v1";
const DEFAULT_SILICONFLOW_STT_MODEL = "FunAudioLLM/SenseVoiceSmall";
const TRANSCRIBE_TIMEOUT_MS = 60_000;

export function toCloudSttConfig(config: VoiceApiConfig | undefined | null): CloudSttConfig | null {
    if (!config) return null;
    if (config.enableSTT === false) return null;
    if (!config.apiKey?.trim()) return null;
    if (config.provider === "SiliconFlow") {
        return {
            baseUrl: (config.baseUrl || SILICONFLOW_BASE_URL).trim().replace(/\/+$/, ""),
            apiKey: config.apiKey.trim(),
            model: config.sttModel?.trim() || DEFAULT_SILICONFLOW_STT_MODEL,
        };
    }
    // 这些家只负责发声，没有 /audio/transcriptions，打过去只会白等一个 404。
    if (config.provider === "Minimax" || config.provider === "FishAudio" || config.provider === "ElevenLabs") {
        return null;
    }
    // 其余（OpenAI、中转、自建）只要有地址就按 OpenAI 兼容接口试一次：
    // 失败会自动换下一条候选，总比「明明配了却一个候选都没有」强。
    if (config.provider !== "OpenAI" && !config.baseUrl?.trim()) return null;
    return {
        baseUrl: (config.baseUrl || "https://api.openai.com/v1").trim().replace(/\/+$/, ""),
        apiKey: config.apiKey.trim(),
        model: config.sttModel?.trim() || DEFAULT_STT_MODEL,
    };
}

/**
 * 按优先级列出所有可用的云端识别配置：
 *   1. 角色/全局的「语音转文字」专用绑定（sttConfigId）——识别单独指定，不受合成方案影响；
 *   2. 角色的语音方案（voiceConfigId，兼容老用户的绑定习惯）；
 *   3. 其余配置按顺序兜底（同接口不同 Key 也算两条）。
 * 前一条失败（超时、额度、服务商抽风）就试下一条，这样「主用 OpenAI / 备用硅基流动」
 * 才真的能兜住，而不是主用一挂就整条按住说话废掉。
 */
export function resolveCloudSttCandidates(characterId?: string, appId = "chat"): CloudSttConfig[] {
    const configs = loadVoiceConfigs();
    const ordered: CloudSttConfig[] = [];
    const seen = new Set<string>();
    const push = (config: VoiceApiConfig | undefined) => {
        const cloud = toCloudSttConfig(config);
        if (!cloud) return;
        // 同一个接口 + 同一把钥匙才算重复；同接口不同 key 是有效备用（额度/封号各不相干）。
        const key = `${cloud.baseUrl}|${cloud.apiKey}`;
        if (seen.has(key)) return;
        seen.add(key);
        ordered.push(cloud);
    };
    const slot = resolveBinding(loadBindingConfig(), characterId, appId);
    push(configs.find(c => c.id === slot.sttConfigId));
    push(configs.find(c => c.id === slot.voiceConfigId));
    for (const config of configs) push(config);
    return ordered;
}

/** 第一条可用配置（老调用点沿用这个）。没有则返回 null。 */
export function resolveCloudSttConfig(characterId?: string, appId = "chat"): CloudSttConfig | null {
    return resolveCloudSttCandidates(characterId, appId)[0] ?? null;
}

export async function transcribeBoundRecording(blob: Blob, signal: AbortSignal, characterId?: string, appId = "chat", language?: "zh" | "en"): Promise<string> {
    const { text } = await transcribeBoundRecordingDetail(blob, signal, characterId, appId, language); if (!text) throw new Error("未识别到文字"); return text;
}

export { isCallRecordingSupported, startCallRecording, type ActiveCallRecording } from "./hold-recording";

/** Use an explicitly bound provider, or the user's own VPS when no recognition binding is selected. */
export type BoundTranscription = { text: string; voiceHint: string };

export async function transcribeBoundRecordingDetail(blob: Blob, signal: AbortSignal, characterId?: string, appId = "chat", language?: "zh" | "en"): Promise<BoundTranscription> {
    if (signal.aborted) throw new Error("已取消转写");
    const slot = resolveBinding(loadBindingConfig(), characterId, appId);
    const selected = slot.sttConfigId || slot.voiceConfigId;
    const config = selected ? toCloudSttConfig(loadVoiceConfigs().find(item => item.id === selected)) : null;
    if (slot.sttConfigId && !config) throw new Error("绑定的语音转文字方案不可用，请检查设置或解除绑定以使用自家 VPS");
    try {
        let detail = config ? await transcribeAudioBlobDetail(blob, config, signal, language) : await transcribeVoiceDetail(blob, signal);
        // Text-only transcription APIs cannot provide acoustic emotion. Preserve their
        // transcript and optionally obtain metadata from the existing voice service.
        if (config && !detail.emotion && (!detail.event || /^speech$/i.test(detail.event)) && !detail.sounds.length) {
            const acoustic = new AbortController();
            let cancelWait: (() => void) | undefined;
            const cancelled = new Promise<never>((_, reject) => { cancelWait = () => reject(new DOMException("已取消转写", "AbortError")); });
            const cancel = () => { acoustic.abort(); cancelWait?.(); };
            signal.addEventListener("abort", cancel, {once:true});
            if (signal.aborted) cancel();
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                const extra = await Promise.race([
                    cancelled,
                    transcribeVoiceDetail(blob, acoustic.signal).catch(() => null),
                    new Promise<null>(resolve => { timer = setTimeout(() => { acoustic.abort(); resolve(null); }, 12000); }),
                ]);
                if (extra) detail = {...extra, text:detail.text};
            } finally { clearTimeout(timer); acoustic.abort(); signal.removeEventListener("abort", cancel); }
        }
        const raw = detail.text;
        if (signal.aborted) throw new DOMException("已取消转写", "AbortError");
        const cleaned = correctRecognition(raw).trim();
        const text = /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : "";
        const event = detail?.event?.toLowerCase() || "";
        const detected = (names: string[], min: number) => detail?.sounds?.some(s => names.includes(s.name) && s.prob >= min);
        const sound = ["laugh", "laughter"].includes(event) || detected(["Laughter", "Giggle", "Belly laugh", "Chuckle, chortle"], .35) ? "笑声"
            : ["cry", "crying", "crying, sobbing"].includes(event) || detected(["Crying, sobbing", "Whimper"], .3) ? "哭声"
            : event === "sigh" || detected(["Sigh"], .35) ? "叹气声" : "";
        const mood = new Map([["SAD", "难过"], ["HAPPY", "开心"], ["ANGRY", "生气"], ["FEARFUL", "害怕"], ["SURPRISED", "惊讶"]]).get(detail?.emotion?.toUpperCase() || "");
        if (!text && !sound) throw new Error("未识别到文字");
        const clues = [sound, mood && "语气可能有些" + mood].filter(Boolean).join("，");
        const voiceHint = clues ? "本轮用户录音线索：" + clues + (text ? "。" : "，未识别出文字，不要假设用户说了什么。") + "仅供参考，自然回应，不要断定情绪或复述标签。" : "";
        return { text, voiceHint };
    } catch (e) {
        if (signal.aborted) throw e;
        const detail = (e as Error)?.message || "";
        const status = detail.match(/API 错误 (\d{3})/)?.[1];
        if (status) throw new Error(`录音成功，转写服务返回 HTTP ${status}`);
        if (detail.includes("超时") || detail === "未识别到文字") throw e;
        throw new Error(config ? "录音成功，转写失败，请检查识别方案和网络" : "录音成功，自家 VPS 转写失败，请检查服务器和网络");
    }
}

/** 调 OpenAI 兼容 /audio/transcriptions 把录音转文字。 */
export async function transcribeAudioBlob(blob: Blob, config: CloudSttConfig, signal?: AbortSignal, language?: "zh" | "en"): Promise<string> {
    return (await transcribeAudioBlobDetail(blob, config, signal, language)).text;
}

export function parseCloudTranscription(data: {text?: unknown; emotion?: unknown; event?: unknown; sounds?: unknown; lang?: unknown}) {
    const raw = typeof data.text === "string" ? data.text : "";
    const tags = [...raw.matchAll(/<\|([^|]+)\|>/g)].map(match => match[1]);
    const emotion = typeof data.emotion === "string" ? data.emotion : tags.find(tag => /^(HAPPY|SAD|ANGRY|FEARFUL|SURPRISED|NEUTRAL|EMO_UNKNOWN)$/i.test(tag)) || "";
    const event = typeof data.event === "string" ? data.event : tags.find(tag => /^(Speech|Laughter|Cry|Crying|Sigh|Breath|Cough)$/i.test(tag)) || "";
    const sounds = Array.isArray(data.sounds) ? data.sounds.filter((sound): sound is {name:string;prob:number} => !!sound && typeof sound.name === "string" && typeof sound.prob === "number") : [];
    const lang = typeof data.lang === "string" ? data.lang : tags.find(tag => /^(zh|en|ja|ko|yue|nospeech)$/i.test(tag)) || "";
    return {text:raw.replace(/<\|[^|]+\|>/g, "").trim(), emotion, event, sounds, lang};
}

export async function transcribeAudioBlobDetail(blob: Blob, config: CloudSttConfig, signal?: AbortSignal, language?: "zh" | "en") {
    const type = (blob.type || "").toLowerCase();
    const ext = type.includes("mp4") ? "mp4"
        : type.includes("ogg") ? "ogg"
        : type.includes("wav") ? "wav"
        : "webm";
    const form = new FormData();
    form.set("model", config.model);
    if (language) form.set("language", language);
    form.set("file", blob, `speech.${ext}`);

    const controller = new AbortController();
    const cancel = () => controller.abort(signal?.reason);
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
    try {
        const res = await fetch(`${config.baseUrl}/audio/transcriptions`, {
            method: "POST",
            headers: { Authorization: `Bearer ${config.apiKey}` },
            body: form,
            signal: controller.signal,
        });
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`语音识别 API 错误 ${res.status}: ${text.slice(0, 200)}`);
        }
        const contentType = (res.headers.get("content-type") || "").toLowerCase();
        if (contentType.includes("json")) {
            const data = await res.json() as { text?: unknown };
            return parseCloudTranscription(data);
        }
        // response_format=text 风格的中转直接回纯文本
        return parseCloudTranscription({text: await res.text()});
    } catch (e) {
        if (signal?.aborted) throw e;
        if (e instanceof DOMException && e.name === "AbortError") {
            throw new Error(`语音识别超时（超过 ${Math.round(TRANSCRIBE_TIMEOUT_MS / 1000)} 秒无响应）`);
        }
        throw e;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
    }
}

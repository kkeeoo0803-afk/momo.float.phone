// lib/stt-remote.ts — 手机端语音转写（录音 → 服务端 ASR）
//
// Android WebView 里没有 Web Speech API，语音条没法边说边出字，只能「录一段 →
// POST 给自家 VPS 的 ear /asr，拿回转写文字」。服务端用硅基流动 SenseVoiceSmall，
// 先在服务器上 ffmpeg 统一转 16k 单声道 m4a，所以 WebView 录出的 webm/opus 也能转。
//
// key 与 lib/binaural.ts 共用同一把对外钥匙：网页里必然可见，泄露了也碰不到
// 留言机收件箱，更碰不到服务端的 API key。

const ENDPOINT = "https://050803.best/k-d187249d51a1c8eae7dfe3f3216687b7/ear/asr";
const ACCESS_KEY = "2f438bb630a7cd1af179fa604962df1d";
/** 超时跟着体积走：约 4KB/秒（opus 32kbps），最少 30 秒，最多 180 秒。 */
function timeoutFor(blob: Blob): number {
    const estSec = blob.size / 4000;
    return Math.min(180_000, Math.max(30_000, 20_000 + estSec * 400));
}
const MIN_BYTES = 512;

function extFor(type: string): string {
    const t = (type || "").toLowerCase();
    if (t.includes("mp4") || t.includes("aac") || t.includes("m4a")) return "m4a";
    if (t.includes("ogg")) return "ogg";
    if (t.includes("wav")) return "wav";
    return "webm";
}

export type VoiceSound = { name: string; prob: number };

/** 服务端 2 秒一格给的曲线：呻吟分、抽气分、响度。只用来找「最高那一下」，不显示。 */
export type VoiceCurve = { t: number; moan: number; gasp: number; rms: number };

export type VoiceTranscription = {
    /** 转写出来的文字；纯喘息/叹气这类没有说话内容时为空串 */
    text: string;
    /** SenseVoice 给的情绪：HAPPY / SAD / ANGRY / NEUTRAL / EMO_UNKNOWN … */
    emotion: string;
    /** SenseVoice 给的事件：Speech / Breath / Cough … */
    event: string;
    /** SenseVoice 判定的语种；整段没有语言活动时是 nospeech */
    lang: string;
    /** CED 给的 AudioSet 声音事件（按置信度降序） */
    sounds: VoiceSound[];
    /** 2 秒一格的时间曲线；云端回落（长音频出错）时是空数组 */
    curve: VoiceCurve[];
};

/** 一条语音条的两份内容：界面上看得见的，和只给模型看的。 */
export type VoiceMessage = {
    /** 气泡/正文里的纯文字。只有喘息、没有词句时是空串。 */
    label: string;
    /** 隐藏上下文，拼在模型收到的消息后面，界面全程不显示。 */
    hint: string;
};

/** 把一段录音送上去转写，带回文字、情绪和声音事件。失败抛错。 */
export async function transcribeVoiceDetail(blob: Blob, signal?: AbortSignal): Promise<VoiceTranscription> {
    if (signal?.aborted) throw new DOMException("已取消转写", "AbortError");
    if (!blob || blob.size < MIN_BYTES) throw new Error("录音太短，没听清");

    const form = new FormData();
    form.append("audio", blob, `voice.${extFor(blob.type)}`);

    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const cancel = () => ctrl?.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutFor(blob)) : null;
    try {
        const res = await fetch(`${ENDPOINT}?key=${ACCESS_KEY}`, {
            method: "POST",
            body: form,
            signal: ctrl ? ctrl.signal : undefined,
        });
        const raw = await res.text();
        let data: {
            ok?: unknown;
            text?: unknown;
            error?: unknown;
            emotion?: unknown;
            event?: unknown;
            lang?: unknown;
            sounds?: unknown;
            curve?: unknown;
        } = {};
        try {
            data = JSON.parse(raw);
        } catch {
            data = {};
        }
        if (!res.ok || data.ok === false) {
            const reason = typeof data.error === "string" && data.error ? data.error : `HTTP ${res.status}`;
            throw new Error(`转写服务出错（${reason}）`);
        }
        return {
            text: typeof data.text === "string" ? data.text.trim() : "",
            emotion: typeof data.emotion === "string" ? data.emotion.replace(/<\||\|>/g, "").trim() : "",
            event: typeof data.event === "string" ? data.event : "",
            lang: typeof data.lang === "string" ? data.lang : "",
            sounds: Array.isArray(data.sounds)
                ? (data.sounds as VoiceSound[]).filter((s) => s && typeof s.name === "string")
                : [],
            curve: Array.isArray(data.curve)
                ? (data.curve as VoiceCurve[]).filter(
                      (c) => c && typeof c.t === "number" && typeof c.moan === "number",
                  )
                : [],
        };
    } catch (e) {
        if (signal?.aborted) throw new DOMException("已取消转写", "AbortError");
        if (e instanceof DOMException && e.name === "AbortError") throw new Error("转写超时，网络不太好");
        throw e instanceof Error ? e : new Error("转写失败");
    } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
    }
}

// ── 把转写结果整理成一条消息 ──
// 界面只看 label（纯文字，不带任何标签）；模型额外拿到 hint，拼在 [语音条:…] 后面，
// 用来告诉它「这段声音里到底发生了什么」。hint 永远不渲染。

// ── 认得出的是「有没有在说话」，认不出的是「这是不是娇喘」 ──
// 实测（16 闷哼 / 17 呻吟 / 18）：
//   17、18 → event=Breath，lang=nospeech，Gasp .155 / Wheeze .147
//   16 闷哼 → event=Speech，text 只剩「。」，气声分几乎为 0
// CED 的 Groan 对手机近讲录音恒为 0.000，不再当判据。

const NOISE_CHARS = /[\s.。，、…!！?？~～"'“”‘’·—\-]/g;

/** SenseVoice 的情绪标签 → 一句给模型看的描述。只在「普通说话」兜底里用。 */
const EMOTION_ZH: Record<string, string> = {
    HAPPY: "听起来挺开心的",
    SAD: "听起来有点难过",
    ANGRY: "听起来有点生气",
};

function probOf(sounds: VoiceSound[], name: string): number {
    const hit = sounds.find((s) => s.name === name);
    return hit ? hit.prob : 0;
}

/** AudioSet 里所有「人声在唱」的类。实测：19 摇篮曲 Child singing .455 / Lullaby .389；20 哼歌 Humming .781。 */
const SING_CLASSES = [
    "Singing",
    "Male singing",
    "Female singing",
    "Child singing",
    "Choir",
    "Vocal music",
    "Humming",
    "Lullaby",
    "Mantra",
];

function singOf(sounds: VoiceSound[]): number {
    return SING_CLASSES.reduce((m, n) => Math.max(m, probOf(sounds, n)), 0);
}

function soundOf(t: VoiceTranscription): "breath" | "cry" | "laugh" | "sing" | "silence" | "" {
    // 笑声、哭声这类有独立声学特征的先判
    const cry = Math.max(probOf(t.sounds, "Crying, sobbing"), probOf(t.sounds, "Whimper"));
    if (cry >= 0.3) return "cry";
    const laugh = Math.max(probOf(t.sounds, "Laughter"), probOf(t.sounds, "Giggle"), probOf(t.sounds, "Belly laugh"), probOf(t.sounds, "Chuckle, chortle"));
    if (laugh >= 0.35) return "laugh";
    if (singOf(t.sounds) >= 0.3) return "sing";

    const gasp = probOf(t.sounds, "Gasp");
    const pant = probOf(t.sounds, "Pant");
    const wheeze = probOf(t.sounds, "Wheeze");
    const breathing = probOf(t.sounds, "Breathing");
    const babbling = probOf(t.sounds, "Babbling");

    // 实测定稿：16 / 17 / 18 三段都是呻吟娇喘，命中路径各不相同——
    //   17：event=Breath + Gasp .155
    //   16：event 误判 Speech，靠 Babbling .235（含混人声）
    //   18：event=Breath + Wheeze .147 + Breathing .108
    // 只要「整段没有一个字，但有人在出声」，就按呻吟处理：宁可认成喘，
    // 也别让角色回「你说什么」。
    if (gasp >= 0.12 || pant >= 0.25) return "breath";
    if (t.event === "Breath" || babbling >= 0.15 || wheeze >= 0.13 || breathing >= 0.1) return "breath";

    // 整段静音/底噪：语言活动为 nospeech，但没有任何可辨识的人声特征 → 不发
    if (t.lang === "nospeech") return "silence";
    return "";
}

/**
 * 在 2 秒一格的曲线上找「最高那一下」。
 * 条件：峰值 ≥ 0.3，并且明显高过整段中位数（避免一直平着喘也报时间）。
 * 返回前半段的起点（峰值往前 6 秒）和峰值时刻；找不到就是 null。
 */
function climaxOf(curve: VoiceCurve[]): { start: number; peak: number } | null {
    if (!Array.isArray(curve) || curve.length < 4) return null;
    const rows = curve.filter((c) => c && Number.isFinite(c.moan));
    if (rows.length < 4) return null;
    const max = Math.max(...rows.map((c) => c.moan));
    if (max < 0.3) return null;
    const sorted = rows.map((c) => c.moan).sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    if (max < Math.max(0.3, med * 2)) return null;
    const hit = rows.find((c) => c.moan === max);
    if (!hit) return null;
    const peak = Math.round(hit.t);
    return { start: Math.max(0, peak - 6), peak };
}

/** 转写结果 → 「界面上显示的」+「只给模型看的」两份内容。 */
export function describeVoice(t: VoiceTranscription): VoiceMessage {
    const raw = (t.text || "")
        .replace(/\[[^\]]{0,8}\]/g, "")
        // 云端回落时会往句子里塞情绪 emoji，界面不要
        .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "")
        .trim();
    const plain = raw.replace(NOISE_CHARS, "");
    // 一个字都没有（只剩句号、省略号这种）才算「没说话」；「嗯」「啊」是真实回应，留着
    const noChars = !plain;

    if (noChars) {
        const s = soundOf(t);
        const open = "这段语音里没有一个字，";
        if (s === "breath") return { label: "", hint: `（${open}只有一阵阵压不住的娇喘声，断断续续的，软软的）` };
        if (s === "cry") return { label: "", hint: `（${open}只听见压着的抽气声，像在忍哭）` };
        if (s === "laugh") return { label: "", hint: `（${open}只有忍不住的笑声）` };
        if (s === "sing") return { label: "", hint: `（${open}只有哼歌的声音，一句一句的，没有词）` };
        if (s === "silence") return { label: "", hint: "" };
        return { label: "", hint: `（${open}只有一点很轻的声音）` };
    }

    // 说完了还带着喘/哭：有词也一样要让角色知道后面发生了什么。
    // 一律用声学分判，不用 SenseVoice 的 emotion 标签（它经常把娇喘也标成 SAD）。
    const moan = probOf(t.sounds, "Wail, moan");
    const cry = probOf(t.sounds, "Crying, sobbing");
    const whimper = probOf(t.sounds, "Whimper");
    const laugh = Math.max(
        probOf(t.sounds, "Laughter"),
        probOf(t.sounds, "Giggle"),
        probOf(t.sounds, "Belly laugh"),
        probOf(t.sounds, "Chuckle, chortle"),
    );
    const climax = climaxOf(t.curve);
    const crying = cry >= 0.3 || (whimper >= 0.3 && moan < 0.25);

    if (climax) {
        const tail = crying ? "一边喘一边哭，抽气声一声接一声，整个人都软了）" : "那就是到的瞬间，之后才软下来）";
        return {
            label: raw,
            hint: `（说完这几个字，声音就没停过，一声比一声急、一声比一声高，从第 ${climax.start} 秒左右开始往上冲，到第 ${climax.peak} 秒那一下像要飞了、要上天了似的拔到最高——${tail}`,
        };
    }
    if (moan >= 0.3 || probOf(t.sounds, "Gasp") >= 0.3) {
        const tail = crying ? "，哭着喘，抽气声一阵一阵的" : "，一声接一声，一直到录完";
        return {
            label: raw,
            hint: `（说完这几个字，后面全是一阵阵压不住的娇喘${tail}）`,
        };
    }
    if (crying) {
        return {
            label: raw,
            hint: "（这几个字是哭着说出来的，声音一直在抖，说得断断续续的，后面还有压不住的抽气）",
        };
    }
    if (laugh >= 0.35) {
        return { label: raw, hint: "（这句话是笑着说的，笑着笑着就说不利索了）" };
    }
    // 唱歌：有词也照旧显示词，但要让角色知道这是「唱」出来的
    if (singOf(t.sounds) >= 0.3) {
        return { label: raw, hint: "（这几个字是唱出来的，带着调子，不是随口说的）" };
    }

    // 普通说话：SenseVoice 说难过/开心才转述一句。
    // 羞羞时不带这句——娇喘它也会标成 SAD，所以只要曲线或声学里出现过喘/抽气，就不说难过。
    const breathy =
        t.curve.some((c) => c.moan >= 0.2 || c.gasp >= 0.2) ||
        probOf(t.sounds, "Wail, moan") >= 0.2 ||
        probOf(t.sounds, "Gasp") >= 0.2 ||
        probOf(t.sounds, "Pant") >= 0.2;
    const emo = breathy ? "" : EMOTION_ZH[(t.emotion || "").toUpperCase()] || "";
    return { label: raw, hint: emo ? `（${emo}）` : "" };
}

/** 一步到位：录音 → 转写 → 界面文字 + 隐藏提示。 */
export async function transcribeVoiceMessage(blob: Blob): Promise<VoiceMessage> {
    return describeVoice(await transcribeVoiceDetail(blob));
}

/** 兼容旧调用：只要界面上那一段文字。 */
export async function transcribeVoiceBlob(blob: Blob): Promise<string> {
    return (await transcribeVoiceMessage(blob)).label;
}

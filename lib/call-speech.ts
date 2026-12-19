const speechTagPattern = /[（(]\s*(?:laughs|chuckle|coughs|clear-throat|groans|breath|pant|inhale|exhale|gasps|sniffs|sighs|snorts|burps|lip-smacking|humming|hissing|emm|sneezes)\s*[)）]/gi;
const withoutSpeechTags = (text: string) => text.replace(speechTagPattern, "");

/** Sentence-level TTS prefetch. Contains no network or browser side effects. */
export function splitCallSpeech(text: string): string[] {
    text = text.replace(/^[ \t]*[「」『』“”"'‘’]+[ \t]*$/gm, "");
    const units: string[] = [];
    const stack: string[] = [];
    const pairs: Record<string, string> = { "(": ")", "（": "）", "[": "]", "【": "】", "<": ">" };
    const quotePairs: Record<string, string> = { "“": "”", "‘": "’", "「": "」", "『": "』", '"': '"', "'": "'" };
    let quote: string | null = null;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (quote) {
            if (char === quote) {
                quote = null;
                if (/[。！？!?；;]/.test(char)) continue;
                // CJK sentence punctuation is inside the closing quote. Split after it.
                if (/[。！？!?；;]/.test(text[i - 1] ?? "")) {
                    const unit = text.slice(start, i + 1).trim();
                    if (unit) units.push(unit);
                    start = i + 1;
                }
            }
            if (quote && /[。！？!?；;\n]/.test(char) && text[i + 1] !== quote) {
                const unit = text.slice(start, i + 1).trim();
                if (unit) units.push(unit);
                start = i + 1;
            }
            continue;
        }
        if (!stack.length && quotePairs[char] && !(char === "'" && /[a-zA-Z]/.test(text[i - 1] || "") && /[a-zA-Z]/.test(text[i + 1] || ""))) { quote = quotePairs[char]; continue; }
        if (pairs[char]) stack.push(pairs[char]);
        else if (stack.at(-1) === char) stack.pop();
        if (stack.length) continue;
        // English periods split only at a likely sentence boundary. Preserve
        // decimals, initials, abbreviations and ellipses.
        if (char === ".") {
            const prefix = text.slice(start, i + 1);
            if (!/\s+[A-Z“"\u4e00-\u9fff]/.test(text.slice(i + 1, i + 5))
                || /(?:\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc)|\b[A-Z]|\b(?:e\.g|i\.e))\.$/i.test(prefix)
                || text[i - 1] === "." || text[i + 1] === ".") continue;
        } else if (!/[。！？!?；;\n]/.test(char)) continue;
        while (i + 1 < text.length && /[。！？!?；;\n”’"」』]/.test(text[i + 1])) i++;
        const unit = text.slice(start, i + 1).trim();
        if (unit) units.push(unit);
        start = i + 1;
    }
    const tail = text.slice(start).trim();
    if (tail) units.push(tail);
    const result: string[] = [];
    for (let unit of units) {
        while (unit.length > 100) {
            // The scanner above protects structural brackets. Never soft-split
            // a unit that contains metadata, directions or bracketed content.
            if (/[\[\]【】<>（）()]/.test(unit)) break;
            const matches = [...unit.slice(0, 130).matchAll(/[，,、；;]/g)].filter(match => (match.index ?? 0) >= 45);
            const match = matches.at(-1);
            if (!match || match.index == null) break;
            const cut = match.index + 1;
            result.push(unit.slice(0, cut).trim());
            unit = unit.slice(cut).trim();
        }
        if (unit) result.push(unit);
    }
    // A tag on its own line must travel with speech, never as a separate TTS request.
    const joined: string[] = [];
    let pendingTags = "";
    for (const unit of result) {
        if (!/[\p{L}\p{N}]/u.test(withoutSpeechTags(unit))) {
            if (withoutSpeechTags(unit) !== unit) pendingTags += unit + " ";
            continue;
        }
        joined.push(pendingTags + unit);
        pendingTags = "";
    }
    if (pendingTags && joined.length) joined[joined.length - 1] += " " + pendingTags.trim();
    return joined;
}

/** A brief breath between sentences, with occasional longer reflective pauses. */
export function callSentencePause(text: string, index: number): number {
    if (/[.…]{2,}|…|(?:想一想|想想|等一下|让我想)/.test(text)) return 1800;
    if (index > 0 && index % 5 === 0) return 2200;
    return /[？?][」”"']?$/.test(text.trim()) ? 650 : 320;
}

function waitForCallPause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(new DOMException("通话已取消", "AbortError")); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
    });
}

type Playback = { promise: Promise<void>; abort: () => void };

/** One synthesis request at a time, at most one sentence ahead of playback. */
export async function playCallSpeechUnits<T>(options: {
    units: string[];
    signal: AbortSignal;
    synthesize: (text: string, signal: AbortSignal) => Promise<T | null>;
    play: (clip: T, index: number) => Playback;
    onPlayed?: (clip: T) => void;
    onStart?: (text: string) => void;
    pauseAfter?: (text: string, index: number) => number;
}): Promise<T[]> {
    const { units, signal } = options;
    const check = () => { if (signal.aborted) throw new DOMException("通话已取消", "AbortError"); };
    const prepare = async (index: number) => {
        check();
        const clip = await options.synthesize(units[index], signal);
        check();
        if (clip === null) throw new Error("语音服务没有返回音频");
        return clip;
    };
    // Settle prefetch rejections immediately, even while playback is pending.
    const settle = (task: Promise<T>) => task.then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
    );
    const clips: T[] = [];
    let pending = units.length ? settle(prepare(0)) : null;
    for (let i = 0; i < units.length; i++) {
        check();
        const result = await pending!;
        if (!result.ok) throw result.error;
        check();
        const playback = options.play(result.value, i);
        options.onStart?.(units[i]);
        const cancelPlayback = () => playback.abort();
        signal.addEventListener("abort", cancelPlayback, { once: true });
        if (signal.aborted) cancelPlayback();
        pending = !signal.aborted && i + 1 < units.length ? settle(prepare(i + 1)) : null;
        try {
            await playback.promise;
            check();
            clips.push(result.value);
            options.onPlayed?.(result.value);
            if (i + 1 < units.length && options.pauseAfter) {
                await waitForCallPause(Math.max(0, options.pauseAfter(units[i], i)), signal);
                check();
            }
        } finally {
            signal.removeEventListener("abort", cancelPlayback);
        }
    }
    return clips;
}

/** Only publishes plain sentences. A control marker holds the entire remaining
 * suffix for the normal complete-response parser. No published prefix changes.
 */
export function createCallSentencePublisher(publish: (text: string) => void | Promise<void>) {
    let buffer = "";
    let published = "";
    let held = false;
    return {
        async push(delta: string) {
            buffer += delta;
            if (held) return;
            while (buffer) {
                // Keep one visible character of lookahead for a pipe, closing
                // quote, another punctuation mark or metadata split across deltas.
                let newline = buffer.indexOf("\n");
                while (newline >= 0) {
                    const prefix = buffer.slice(0, newline + 1);
                    if (/[\p{L}\p{N}]/u.test(withoutSpeechTags(prefix)) || withoutSpeechTags(prefix) === prefix) break;
                    newline = buffer.indexOf("\n", newline + 1);
                }
                const first = splitCallSpeech(buffer)[0];
                const firstIndex = first ? buffer.indexOf(first) : -1;
                const boundary = firstIndex >= 0 ? firstIndex + first.length : 0;
                const next = buffer.slice(boundary).trimStart();
                const inline = boundary > 0 && (newline < 0 || boundary < newline)
                    && /[。！？!?.；;，,、][”’"」』]*$/.test(first) && /^[\p{L}\p{N}“「『]/u.test(next);
                if (!inline && newline < 0) return;
                const end = inline ? boundary : newline + 1;
                const raw = buffer.slice(0, end);
                if (!raw.trim()) {
                    published += raw;
                    buffer = buffer.slice(end);
                    continue;
                }
                const plain = withoutSpeechTags(raw);
                // Wait for the associated sentence when a tag arrives on its own line.
                if (!/[\p{L}\p{N}]/u.test(plain) && plain !== raw) return;
                if (/[\[\]【】<>（）()*|｜@`\\{}]/.test(plain) || /^\s*(?:旁白|动作|action|narration)\s*[：:]/i.test(plain)) { held = true; return; }
                if (/^\s*(?:EN|ZH)\s*[:：]/i.test(raw)) { held = true; return; }
                const hardBoundary = /[。！？!?.；;][”’"」』]*\s*$/.test(raw);
                const softBoundary = /[，,、；;][”’"」』]*\s*$/.test(raw) && raw.trim().length >= 58;
                if (!hardBoundary && !softBoundary) { held = true; return; }
                // Publish only after successful delivery. The caller owns the
                // persistence of delivered text even if later generation fails.
                await publish(raw);
                published += raw;
                buffer = buffer.slice(end);
            }
        },
        get published() { return published; },
    };
}

/** Split ordinary speech sentence-by-sentence without breaking protocol/action blocks. */
export function callReplyLines(text: string): string[] {
    const source = text.trim();
    if (source.includes('|')) return [source];
    if (!source) return [];
    // Rich tags, paired translations and spatial instructions must remain whole;
    // parsing their payload as plain sentences can change their meaning or playback.
    if (/(?:[【\[]\s*(?:语音条|图片|视频|转账|红包|状态栏|内心)|\[HANGUP\]|^\s*(?:EN|ZH)\s*[:：])/im.test(source)
        || /^\s*(?:旁白|动作|action|narration)\s*[:：]/im.test(source)
        || /@[\p{L}\p{N}]+(?:→[\p{L}\p{N}]+)*/u.test(source)) return [source];
    // Split scanner already tracks balanced parentheses/quotes; don't reject ordinary
    // quoted sentences wholesale. Only keep the full text for unbalanced protocol-like
    // square/angle brackets, which can be streaming control syntax.
    const square = (source.match(/[\[【]/g) || []).length - (source.match(/[\]】]/g) || []).length;
    const angle = (source.match(/</g) || []).length - (source.match(/>/g) || []).length;
    if (square !== 0 || angle !== 0) return [source];
    return splitCallSpeech(source);
}

/** Use the same sequence when muted or when a provider fails partway through. */
export async function revealCallLines(text: string, show: (text: string) => void, current: () => boolean, from = 0) {
    const lines = splitCallSpeech(text);
    for (let i = from; i < lines.length && current(); i++) {
        if (i > 0) await new Promise<void>(resolve => setTimeout(resolve, Math.min(2600, Math.max(750, lines[i - 1].length * 95))));
        if (!current()) return;
        show(lines[i]);
    }
}

/** Adjacent clips share the endpoint, without replaying the entire route. */
export function routeSection<T>(route: T[], index: number, total: number) {
    if (total <= 1 || route.length <= 1) return route;
    const at = (i: number) => Math.round((route.length - 1) * i / total);
    return route.slice(at(index), at(index + 1) + 1);
}

import { pinyin } from 'pinyin-pro';

export type CallName = { id: string; name: string; aliases?: string[] };
const sound = (value: string) => pinyin(value, { toneType: 'none', type: 'array' }).join('-');

/** Exact names always win. Only use a homophone when it identifies one participant. */
export function correctTranscript(raw: string, roster: CallName[], active: string[]) {
    const text = raw.replace(/<\|[^|>]{1,48}\|>|[【[(（](?:音乐|噪音|掌声|笑声|叹气|呼吸声|咳嗽声|无语音|静音|noise|music|silence|laughter|breath|cough)[】\])）]/gi, '').trim();
    if (!/[\p{L}\p{N}]/u.test(text) || /^(?:感谢观看|谢谢观看|请不吝点赞订阅转发|字幕由.*提供|thank you for watching)[。.!！]*$/i.test(text)) return '';
    if (!/[\u3400-\u9fff]{2}/.test(text)) return text;
    const exact = new Set<string>();
    const candidates = new Map<string, Map<string, string>>();
    const lengths = new Set<number>();
    for (const { id, name, aliases } of roster) {
        const short = /^[\u4e00-\u9fff]{3}$/.test(name) || /^(?:东方|闻人|欧阳|上官|慕容|司马|南宫|诸葛)..$/.test(name) ? name.slice(-2) : '';
        for (const entry of [name, short, ...aliases || []]) {
            const word = entry.trim();
            if (word.length < 2 || word.length > 8) continue;
            exact.add(word);
            lengths.add(word.length);
            if (!/^[\u3400-\u9fff]{2,6}$/.test(word)) continue;
            const key = sound(word);
            const matches = candidates.get(key) ?? new Map<string,string>();
            if (!matches.has(id)) matches.set(id, word);
            candidates.set(key, matches);
        }
    }
    const sizes = [...lengths].sort((a,b) => b-a);
    let out = '';
    for (let i = 0; i < text.length;) {
        let replacement = '';
        for (const n of sizes) {
            const part = text.slice(i,i+n);
            if (part.length !== n) continue;
            if (exact.has(part)) { replacement = part; break; }
            const before = text.slice(0,i), after = text.slice(i+n);
            const address = /(?:^|[，。！？、\s]|喂|嘿|嗨|晚安|你好|早安|我想你了)$/.test(before) && /^(?:$|[，。！？、\s]|啊|呀|呢|你|在吗|听|快|我|别|早安|晚安)/.test(after);
            if (!address && !(n >= 3 && /(?:叫|找|问|跟|想念|喜欢|告诉|是)$/.test(before))) continue;
            if (!/^[\u3400-\u9fff]+$/.test(part)) continue;
            const matches = candidates.get(sound(part));
            if (matches?.size !== 1) continue;
            const [[id, word]] = [...matches];
            if (!active.includes(id)) continue;
            replacement = word;
            break;
        }
        out += replacement || text[i];
        i += replacement.length || 1;
    }
    return out;
}

export function callIntent(text = '') {
    const s = text.trim().replace(/[。!！~～，,\s.]+$/g, '');
    // Uncertain plans and discussions about hanging up are not immediate commands.
    if (/(?:可能|也许|或许|说不定|待会儿?|稍后|到时候|以后|准备|打算|考虑).{0,20}(?:挂|结束|断开)|(?:挂(?:断|掉)?(?:电话|通话)?).{0,8}(?:的话|怎么办|会怎样)/.test(s)) return 'stay';
    // Explicit end-call request anywhere in a sentence takes priority over casual farewells.
    if (/(?:不|别|未|没|禁止|不许|不能|还想|等等|等会|不要|如果|假如|为什么|怎么|谁|说过|刚才|再过|等下|一会).{0,12}(?:挂|结束|断开)|(?:don['’]?t|not|never).{0,12}hang up/i.test(s)) return 'stay';
    if (/(?:挂(?:断)?(?:电话|通话)?|挂掉(?:电话)?|结束(?:这次|本次)?通话)|\b(?:hang up|end the call)\b/i.test(s) && !/^(?:挂|挂[？?])$/.test(s)) return 'end';
    // Short departures / waiting / errands are not a request to end the call.
    if (/(?:我|我先|等我|马上|一会儿?|等下|等会儿?|待会儿?).{0,16}(?:去|先去|回来|拿|取|买|接|处理|上个厕所|倒杯|泡杯|找一下|看一下)|(?:等我一下|稍等|先别挂|不要挂|不挂|别挂|先等等|一会儿回来)/i.test(s)) return 'stay';
    return 'normal';
}
export function closingTurn(text: string | undefined, exhausted: boolean, proactive: boolean) {
    const intent = callIntent(text);
    // 自动搭话轮次上限只停止后续主动搭话，不是通话结束条件。
    const forced = intent === 'end';
    const allowed = proactive && intent === 'normal' && !exhausted;
    return {
        note: forced ? '对方明确要求结束通话。请自然道别，随后结束通话。' : allowed ? '不要仅因“拜拜”“再见”“晚安”等道别词结束通话。只有对方清楚要求挂断/结束这次通话时才附加 [HANGUP]；如果对方说要暂时离开（例如去拿奶茶、取东西、稍后回来），继续保持通话，可以说会等对方回来。你也可以根据氛围选择安静陪伴，不必每次都主动找话题。' : '继续保持通话，不要主动挂断，不要输出挂断标记。',
        finish: (reply: string) => forced || (allowed && new RegExp(HANGUP_MARKER.source + '\\s*$', 'i').test(reply) && !!stripHangup(reply)),
    };
}
export const HANGUP_MARKER = /[\[【]\s*(?:HANGUP|挂断(?:语音|视频)?通话|挂断电话|结束(?:语音|视频)?通话)\s*[\]】]/gi;
export const stripHangup = (s: string) => s.replace(HANGUP_MARKER, '').trim();
export function emotionLimiter() {
    // Keep the model's supported interjections across turns. Only collapse exact
    // adjacent duplicates, which otherwise produce repeated synthetic breaths.
    return (s: string, _turn: number) => s.replace(/(\((?:sighs|breath|inhale|exhale)\))(?:\s*\1)+/gi, '$1');
}

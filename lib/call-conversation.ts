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
    if (/(?:不|别|未|没|禁止|不能|还想|等等|等会|不要|如果|假如|为什么|怎么|谁|说过|刚才|再过|等下|一会).{0,12}(?:挂|结束|断开)|(?:don['’]?t|not|never).{0,12}hang up/i.test(s)) return 'stay';
    return /(?:^|[，,。！\s])(?:好(?:了|吧)?|那|行|再见|拜拜|晚安)?(?:请|麻烦)?(?:我们|咱们|你|我)?(?:可以|现在|就|先|帮我|把电话|直接|赶紧|快){0,3}(?:挂(?:断)?(?:电话|通话)?|结束(?:这次|本次)?通话|挂掉(?:电话)?)(?:吧|了|啦|咯|哦|啊|好吗|可以吗){0,2}[？?]?$|^(?:please )?(?:hang up|end the call)(?: please)?$/i.test(s) && !/^(?:挂|挂[？?])$/.test(s) ? 'end' : 'normal';
}
export function closingTurn(text: string | undefined, exhausted: boolean, proactive: boolean) {
    const intent = callIntent(text);
    const forced = exhausted || intent === 'end';
    const allowed = proactive && intent === 'normal';
    return {
        note: forced ? '这是通话最后一轮。请按人设简短道别，不要提问，随后结束通话。' : allowed ? '仅当你按人设和当前语境确定要结束整场通话时，先自然道别，在最后一句末尾附上 [HANGUP]。正常交谈不要加。' : '继续通话，不要主动挂断，不要输出挂断标记。',
        finish: (reply: string) => forced || (allowed && /\[HANGUP\]\s*$/i.test(reply) && !!stripHangup(reply)),
    };
}
export const stripHangup = (s: string) => s.replace(/\[HANGUP\]/gi,'').trim();
export function emotionLimiter() {
    let last = -3;
    return (s: string, turn: number) => s.replace(/\((?:sighs|breath|inhale|exhale)\)/gi, tag => {
        if (turn - last < 3) return '';
        last = turn;
        return tag;
    });
}

import { extractSpatialRoute } from "./spatial-route";

// Stage directions can appear inline and can contain nested brackets.
const ACTION = /exhal(?:e|es|ing)|inhal(?:e|es|ing)|breath(?:ing)?|chuckl(?:e|es|ing)|laugh(?:s|ing)?|sigh(?:s|ing)?|whisper(?:s|ing)?|gasp(?:s|ing)?|喘息|轻笑|叹气|低声|耳语|动作|旁白|小钢珠|压紧|抵了|抬手|伸手|抬起|低头|抬头|侧头|偏头|歪头|转头|摇头|点头|闭眼|眨眼|垂眸|抬眸|目光|眼神|嘴角|唇角|嗓音|语气|声音.{0,8}(?:低|轻|哑|柔)|靠近|凑近|贴近|俯身|起身|转身|走到|绕到|退后|抱住|搂住|揽住|握住|牵起|摸了|摸摸|揉了|揉揉|亲了|吻了|吻上|呼吸|笑了|笑着|笑出|笑意|温柔地|轻轻地|缓缓地/i;

// Only exact MiniMax interjections are preserved, never arbitrary stage directions.
const interjections = new Set('laughs chuckle coughs clear-throat groans breath pant inhale exhale gasps sniffs sighs snorts burps lip-smacking humming hissing emm sneezes'.split(' '));
export function removeSpeechTags(text: string): string {
    return text.replace(/[（(]\s*([a-z-]+)\s*[)）]/gi, (raw, tag: string) => interjections.has(tag.toLowerCase()) ? '' : raw);
}
function stripBrackets(text: string, keepTags: boolean): string {
    const closing: Record<string, string> = { "(": ")", "（": "）", "[": "]", "【": "】" };
    let output = "";
    for (let i = 0; i < text.length; i++) {
        const close = closing[text[i]];
        if (!close) { output += text[i]; continue; }
        const stack = [close];
        let end = i + 1;
        for (; end < text.length && stack.length; end++) {
            const char = text[end];
            if (closing[char]) stack.push(closing[char]);
            else if (char === stack[stack.length - 1]) stack.pop();
        }
        if (stack.length) { output += text[i]; continue; }
        const inner = text.slice(i + 1, end - 1);
        const lineStart = text.lastIndexOf("\n", i - 1) + 1;
        const nextNewline = text.indexOf("\n", end);
        const lineEnd = nextNewline < 0 ? text.length : nextNewline;
        const quoteOnly = (value: string) => !value.replace(/[「」『』“”"'‘’\s]/g, "");
        const standalone = quoteOnly(text.slice(lineStart, i)) && quoteOnly(text.slice(end, lineEnd));
        const tag = inner.trim().toLowerCase();
        if (interjections.has(tag)) {
            if (keepTags && (close === ')' || close === '）')) output += `(${tag})`;
        } else if (!standalone && !ACTION.test(inner)) output += text[i] + stripBrackets(inner, false) + close;
        i = end - 1;
    }
    return output;
}

/** Hide playback instructions while retaining visible character actions. */
export function cleanCallControls(text: string, spatial = false) {
    const plain = text.replace(/[\[【]\s*(?:HANGUP|挂断(?:语音|视频)?通话|挂断电话|结束(?:语音|视频)?通话)\s*[\]】]/gi, '').replace(/[(（【\[]\s*(?:贴近|靠近|凑近|退开|贴耳|退后)\s*[)）】\]]/g, '')
        .replace(/^\s*(?:贴近|靠近|凑近|退开|贴耳|退后)(?:[：:]|(?=\s*$))/gm, '');
    return spatial ? plain : plain.replace(/<#\s*\d*\.?\d+\s*#>/g, '');
}

export function cleanCallDisplayText(text: string): string {
    text = cleanCallControls(text);
    return removeSpeechTags(extractSpatialRoute(text).text)
        // TTS timing directives affect synthesis only; never expose them in call captions.
        .replace(/<#\s*\d+(?:\.\d+)?\s*#>/g, "")
        .replace(/[（(\[【]\s*(?:breath(?:ing)?|exhal(?:e|es|ing)|inhal(?:e|es|ing)|chuckl(?:e|es|ing)|laugh(?:s|ing)?|sigh(?:s|ing)?|whisper(?:s|ing)?|gasp(?:s|ing)?)\s*[)）\]】]/gi, "")
        .replace(/^(?:贴近|凑近|靠近|退开|退后|旁白|动作)\s*$/gm, "")
        .replace(/^[ \t]*[「」『』“”"'‘’]+[ \t]*$/gm, "")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** Remove stage directions before synthesis. Display text remains unchanged. */
export function stripActionsForSpeech(text: string, keepTags = false): string {
    const cleaned = extractSpatialRoute(cleanCallControls(text)).text.replace(/^\s*[「“"]([（(][\s\S]*[）)])\s*[」”"]\s*$/gm, "$1")
        .replace(/[【\[]\s*(?:内心|心理活动)(?:独白)?[】\]][\s\S]*?(?:[【\[]\s*\/\s*(?:内心|心理活动)(?:独白)?[】\]]|$)/g, "")
        .replace(/\*{1,2}[^*\n]+\*{1,2}/g, "")
        .replace(/<(?:action|narration|stage_direction)\b[^>]*>[\s\S]*?<\/(?:action|narration|stage_direction)>/gi, "");
    return stripBrackets(cleaned, keepTags)
        .replace(/^[ \t]*[「」『』“”"'‘’]+[ \t]*$/gm, "")
        .replace(/^[ \t]*(?:动作|旁白|action|narration)[：:][^\n]*/gim, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

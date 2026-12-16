import { parseAIResponse } from "./rich-message-parser";

export const CALL_MEMORY_NOTE = "每轮在最后一句台词末尾附加 [NEXT:15]，数字由你结合语境决定，代表希望几秒后主动开口。想安静等对方时用 [NEXT:WAIT]，无需说话时可以只输出该标记。群通话放在最后一个说话人台词内。如需记录角色没有说出口的感受，在该角色台词末尾用[内心]…[/内心]简短标注。该标注仅供角色记忆，不能混入台词、动作或旁白，不要输出推理过程。";

// 在富媒体、状态值和语音解析之前隔离私密内容。未闭合的标签也不能朗读。
export function splitCallResponse(raw: string) {
    const thoughts: string[] = [];
    const publicText = raw.replace(/[【\[]\s*内心(?:独白)?\s*[】\]]([\s\S]*?)(?:[【\[]\s*\/\s*内心(?:独白)?\s*[】\]]|$)/g, (_, body: string) => {
        const thought = stripSchedule(body);
        if (thought) thoughts.push(thought);
        return "";
    });
    return { text: stripSchedule(publicText), thought: thoughts.join("\n") };
}

function stripSchedule(text: string) {
    return text.replace(/\[NEXT\b[^\]\n]*(?:\]|$)/gim, '').trim();
}

export function parseCallResponse(raw: string, previousState: Parameters<typeof parseAIResponse>[1]) {
    const { text, thought } = splitCallResponse(raw);
    const parsed = parseAIResponse(text, previousState);
    return { ...parsed, innerMonologue: thought || parsed.innerMonologue };
}

export function nextCallDelay(raw: string): number {
    const visible = raw.replace(/[[【]\s*内心(?:独白)?\s*[\]】][\s\S]*?(?:[[【]\s*\/\s*内心(?:独白)?\s*[\]】]|$)/g, '');
    const tag = visible.match(/\[NEXT\b[^\]\n]*\]/gi)?.pop();
    return Number(tag?.match(/^\[NEXT\s*[:：]\s*(\d{1,5})\s*\]$/i)?.[1] || 0);
}

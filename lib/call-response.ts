import { parseAIResponse } from "./rich-message-parser";

export const CALL_MEMORY_NOTE = "如需记录角色没有说出口的感受，在该角色台词末尾用[内心]…[/内心]简短标注。该标注仅供角色记忆，不能混入台词、动作或旁白，不要输出推理过程。";

// 在富媒体、状态值和语音解析之前隔离私密内容。未闭合的标签也不能朗读。
export function splitCallResponse(raw: string) {
    const thoughts: string[] = [];
    const text = raw.replace(/[【\[]\s*内心(?:独白)?\s*[】\]]([\s\S]*?)(?:[【\[]\s*\/\s*内心(?:独白)?\s*[】\]]|$)/g, (_, body: string) => {
        if (body.trim()) thoughts.push(body.trim());
        return "";
    });
    return { text: text.trim(), thought: thoughts.join("\n") };
}

export function parseCallResponse(raw: string, previousState: Parameters<typeof parseAIResponse>[1]) {
    const { text, thought } = splitCallResponse(raw);
    const parsed = parseAIResponse(text, previousState);
    return { ...parsed, innerMonologue: thought || parsed.innerMonologue };
}

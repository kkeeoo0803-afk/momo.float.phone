import { parseAIResponse } from "./rich-message-parser";

export const CALL_OPENING_NOTE = "电话刚接通，对方拨给你。请先开口，用符合人设和最近聊天语境的一两句自然接电话，不要等对方先说，不要只输出等待标记。";
export const CALL_MEMORY_NOTE = "用户想听长故事时，分多轮讲，每轮充分展开约 500 至 900 个中文字、约 12 至 20 句，分成二至四个自然段，不要只讲四五句，未讲完时末尾用 [NEXT:1] 自动续讲。没有新用户发言时，若上段故事未完，从最后一句之后继续，保持人物、视角、情节一致，不重复、不重新开场、不询问是否继续。用户打断或换话题优先听用户，故事完结用 [NEXT:WAIT]。非故事场景可在最后一句台词末尾附加 [NEXT:15]，数字由你结合语境决定，代表希望几秒后主动开口。想安静等对方时用 [NEXT:WAIT]，选择静默时无需勉强说出台词，可以只输出 [NEXT:WAIT] 和 [内心]…[/内心]，用一两句角色的感受记录当下状态。群通话放在最后一个说话人台词内。如需记录角色没有说出口的感受，在该角色台词末尾用[内心]…[/内心]简短标注。该标注仅在用户点击角色头像打开心声页面时展示，并保存到角色记忆，不能混入台词、动作或旁白，不要输出推理过程。当前角色及其挂载世界书中的 MiniMax 官方语气词标签规则在通话中继续生效，按该角色的设定和当前语境使用，保留英文小括号格式。没有需要时不添加，不默认轻笑、叹气或呼吸，也不为每轮回复固定添加标签。标签必须与对应台词写在同一行并紧贴台词，不能单独成行、单独成句或作为独立语音片段。这些标签用于语音合成，界面会自动隐藏，无需向用户解释，也不要翻译成动作描写。“省略括号动作”不限制适用的语气词标签。";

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

/** Current in-app microphone state, without inferring OS permissions. */
export function callMicrophoneNote(muted: boolean, textInput: boolean): string {
 return [muted ? "用户已在通话界面将麦克风静音，你无法通过该麦克风听到用户说话。不要将静音理解为拒绝或离开，也不要臆测静音期间的声音。" : "用户未在通话界面将麦克风静音，仅根据实际收到的发言回应，不要臆测未收到的声音。", textInput ? "用户当前使用文字输入，文字消息也是本次通话中的发言。" : "用户当前使用语音输入。", "以上是通话界面状态，不代表系统麦克风权限或扬声器状态，无需每轮复述。"].join("\n");
}

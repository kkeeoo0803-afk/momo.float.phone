/** Standalone stage directions. Inline parentheses, code and translations remain speech. */
export type ChatBodySegment = { type: "speech" | "action"; text: string };

export function splitActionNarrationText(content: string, streaming = false): ChatBodySegment[] {
    if (!content.trim()) return [];
    if (/```|`[^`\n]+`/.test(content)) return [{ type: "speech", text: content }];
    const segments: ChatBodySegment[] = [];
    let speech: string[] = [];
    const flush = () => {
        const text = speech.join("\n").trim();
        if (text) segments.push({ type: "speech", text });
        speech = [];
    };
    const lines = content.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
        const trimmed = line.trim();
        // Broken dialogue wrappers occasionally leave an isolated quote on its own line.
        if (/^[「」“”"'『』]+$/.test(trimmed)) continue;
        // Accept the closing quote seen after a parenthesized action, even if its opener is missing.
        const clean = trimmed.replace(/^[「“"]([\s\S]*)[」”"]$/, "$1").replace(/[」”"]+$/, "").trim();
        const pair = clean.match(/^(?:（([\s\S]+)）|\(([\s\S]+)\)|\*([^*\n]+)\*)$/);
        const pending = streaming && index === lines.length - 1 && /^[（(]/.test(clean)
            && !/[)）|｜]/.test(clean);
        if (pair || pending) {
            flush();
            const text = pair ? (pair[1] ?? pair[2] ?? pair[3]).trim() : clean.slice(1).trim();
            if (text) segments.push({ type: "action", text });
        } else if (clean) speech.push(line);
    }
    flush();
    return segments;
}

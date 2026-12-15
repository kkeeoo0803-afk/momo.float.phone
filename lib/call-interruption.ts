const normalize = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Ignore acknowledgements and likely speaker echo before replacing a live turn. */
export function shouldInterruptCall(transcript: string, assistantText: string): boolean {
    const text = normalize(transcript);
    if (!text || /^(嗯+|哦+|啊+|对+|好+|好的|是的|知道了|uh|um|okay|ok|yes|yeah)$/.test(text)) return false;
    if (/^(等等|等一下|停一下|别说了|我还没说完|听我说|stop|wait)/.test(text)) return true;
    if (text.length < 3) return false;
    const spoken = normalize(assistantText);
    if (spoken.includes(text)) return false;
    if (text.length >= 6) {
        let matches = 0;
        for (let i = 0; i < text.length - 1; i++) if (spoken.includes(text.slice(i, i + 2))) matches++;
        if (matches / (text.length - 1) >= 0.8) return false;
    }
    return true;
}

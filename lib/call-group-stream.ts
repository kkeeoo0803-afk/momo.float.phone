import { createCallSentencePublisher } from './call-speech';
type Row = { characterId: string; characterName: string; responseText: string };

/** Publish stable prefixes in speaker order. Ambiguous tails hold later speakers. */
export function createGroupCallPublisher(
    parse: (text: string) => Row[],
    publish: (row: Row, index: number) => void,
) {
    let buffer = '';
    const prefixes = new Map<number, string>();
    return {
        async push(delta: string) {
            buffer += delta;
            if (!/^\s*\[[^\]\n]{1,32}\]:/.test(buffer)) return;
            const rows = parse(buffer);
            for (const [index, row] of rows.entries()) {
                const prefix = prefixes.get(index) || '';
                if (prefix && !row.responseText.startsWith(prefix)) throw new Error('群通话已发布内容发生变化');
                const rest = row.responseText.slice(prefix.length);
                let emitted = '';
                let consumed = 0;
                const publisher = createCallSentencePublisher(text => {
                    const start = rest.indexOf(text, consumed);
                    const end = start < 0 ? rest.length : start + text.length;
                    const raw = rest.slice(consumed, end);
                    publish({ ...row, responseText: raw }, index);
                    emitted += raw;
                    consumed = end;
                });
                // A following speaker header closes the preceding speaker's line.
                await publisher.push(rest + (index < rows.length - 1 ? '\n' : ''));
                const next = (prefix + emitted).trimEnd();
                if (emitted) prefixes.set(index, next);
                if (row.responseText.slice(next.length).trim()) break;
            }
        },
    };
}

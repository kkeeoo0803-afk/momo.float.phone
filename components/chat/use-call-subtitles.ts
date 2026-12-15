import { useLayoutEffect, useRef } from 'react';

/** Follow new lines only while the listener is at the live edge. */
export function useCallSubtitles(entries: readonly unknown[], visible: boolean, minimized: boolean) {
    const ref = useRef<HTMLDivElement>(null);
    const follow = useRef(true);
    const position = useRef(0);
    useLayoutEffect(() => {
        const node = ref.current;
        if (!node || !visible || minimized) return;
        node.scrollTop = follow.current ? node.scrollHeight : position.current;
        const scroll = () => {
            position.current = node.scrollTop;
            follow.current = node.scrollHeight - node.clientHeight - node.scrollTop <= 20;
        };
        node.addEventListener('scroll', scroll, { passive: true });
        return () => node.removeEventListener('scroll', scroll);
    }, [entries, visible, minimized]);
    return ref;
}

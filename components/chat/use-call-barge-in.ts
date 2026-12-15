"use client";

import { useEffect, useRef } from "react";
import { listenForUtterance } from "@/lib/call-listener";
import { transcribeBoundRecording } from "@/lib/stt-cloud";
import { shouldInterruptCall } from "@/lib/call-interruption";

/** Capture while the assistant is busy, then confirm speech before replacing the turn. */
export function useCallBargeIn(options: {
    enabled: boolean;
    contactId?: string;
    scope: "chat" | "group_chat";
    language: Parameters<typeof transcribeBoundRecording>[4];
    spokenText: string;
    onTranscript: (text: string) => void;
}) {
    const latest = useRef(options);
    latest.current = options;
    useEffect(() => {
        if (!options.enabled || document.hidden) return;
        const controller = new AbortController();
        const signal = controller.signal;
        const hide = () => { if (document.hidden) controller.abort(); };
        document.addEventListener("visibilitychange", hide);
        const timer = setTimeout(async () => {
            while (!signal.aborted && latest.current.enabled) {
                try {
                    const spoken = latest.current.spokenText;
                    const blob = await listenForUtterance(signal, () => {}, () => {}, 800, 420);
                    if (signal.aborted || !latest.current.enabled) return;
                    const text = await transcribeBoundRecording(blob, signal,
                        latest.current.contactId, latest.current.scope, latest.current.language);
                    if (signal.aborted || !latest.current.enabled) return;
                    if (!shouldInterruptCall(text, spoken + " " + latest.current.spokenText)) continue;
                    latest.current.onTranscript(text.trim());
                    return;
                } catch (error) {
                    if (signal.aborted) return;
                    // Permission/device errors must not trigger an automatic retry loop.
                    if (!(error instanceof Error) || error.message !== "未识别到文字") return;
                }
            }
        }, 300);
        return () => {
            clearTimeout(timer);
            controller.abort();
            document.removeEventListener("visibilitychange", hide);
        };
    }, [options.enabled]);
}

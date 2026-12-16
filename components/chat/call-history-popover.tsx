"use client";

import { useEffect, useState } from "react";
import { loadChatMessages, type ChatMessage } from "@/lib/chat-storage";

type CallHistoryPopoverProps = {
    sessionId: string;
    open: boolean;
    onToggle: () => void;
};

function messageText(message: ChatMessage): string {
    const value = typeof message.content === "string" ? message.content : "";
    return value.replace(/\[\[.*?\]\]/gs, "").trim();
}

export function CallHistoryPopover({ sessionId, open, onToggle }: CallHistoryPopoverProps) {
    const [messages, setMessages] = useState<ChatMessage[]>([]);

    useEffect(() => {
        if (!open) return;
        const refresh = () => {
            const allMessages = loadChatMessages(sessionId);
            let latestCallStart = -1;
            for (let index = allMessages.length - 1; index >= 0; index--) {
                if (allMessages[index].content.includes("发起了语音通话")) {
                    latestCallStart = index;
                    break;
                }
            }
            const currentCall = allMessages.slice(Math.max(0, latestCallStart));
            setMessages(currentCall.filter(message =>
                (message.origin === "call" || (message.origin == null && message.createdAt >= allMessages[Math.max(0, latestCallStart)]?.createdAt))
                    && (message.role === "user" || message.role === "assistant" || message.role === "system"),
            ));
        };
        refresh();
        window.addEventListener("chat-messages-updated", refresh);
        return () => window.removeEventListener("chat-messages-updated", refresh);
    }, [open, sessionId]);

    return (
        <>
            <button
                type="button"
                className="call-history-toggle"
                onClick={onToggle}
                aria-expanded={open}
                aria-controls="call-history-popover"
                aria-label={open ? "收起聊天记录" : "查看聊天记录"}
                title={open ? "收起聊天记录" : "查看聊天记录"}
            >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M7 10l5 5 5-5" />
                </svg>
            </button>
            {open && (
                <section id="call-history-popover" className="call-history-popover" aria-label="聊天记录">
                    <div className="call-history-popover-head">
                        <span>本次通话记录</span>
                        <button type="button" onClick={onToggle} aria-label="关闭聊天记录">×</button>
                    </div>
                    <div className="call-history-popover-list">
                        {messages.length === 0 ? (
                            <div className="call-history-empty">暂时没有通话记录</div>
                        ) : messages.map(message => {
                            const text = messageText(message);
                            if (!text) return null;
                            return (
                                <div key={message.id} className={`call-history-entry${message.content.includes("语音通话已结束") ? " call-history-entry-system" : ""}`} data-role={message.content.includes("语音通话已结束") ? "system" : message.role}>
                                    {message.content.includes("语音通话已结束") ? (
                                        <div>{text}</div>
                                    ) : (
                                        <>
                                            <div className="call-history-role">{message.role === "user" ? "我" : "对方"}</div>
                                            <div>{text}</div>
                                        </>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </section>
            )}
        </>
    );
}

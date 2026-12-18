"use client";

// 通话字幕条目：长按弹出「重新生成 / 编辑 / 删除」，角色的话另有一个重听按钮。
//
// 原先通话字幕只是纯展示——说错了只能挂断重来，想再听一遍也没办法。这里把
// 聊天页的消息操作搬进通话，并补一个通话特有的「重听」：通话是听觉场景，
// 「刚才那句没听清」是最自然的需求，所以做成常驻小按钮一点即播；破坏性操作
// 收进长按菜单，避免误触。
//
// 长按判定与通话小窗、原生浮窗同一套（480ms + 位移阈值），切环境手感一致。
// 菜单用 portal 挂到 body：字幕区是 overflow 滚动容器，absolute 会被裁掉。

import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type CSSProperties,
    type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";

import { stripActionsForSpeech } from "@/lib/speech-text";

import { ACTION_NARRATION_SPLIT, BilingualTextBlock, splitActionNarration } from "./message-bubble";

/** 长按判定时长，与 call-mini-window / 原生浮窗对齐 */
const LONG_PRESS_MS = 480;
/** 位移超过它就不再算长按（手指在滚字幕时不弹菜单） */
const MOVE_SLOP = 8;

const MENU_WIDTH = 170;
const MENU_ITEM: CSSProperties = {
    display: "block",
    width: "100%",
    textAlign: "left",
    padding: "9px 12px",
    borderRadius: 8,
    border: "none",
    background: "transparent",
    color: "#fff",
    fontSize: 13,
    cursor: "pointer",
};

const REPLAY_BTN: CSSProperties = {
    display: "flex", alignItems: "center", justifyContent: "flex-end",
    alignSelf: "flex-end", marginTop: 5, marginLeft: "auto",
    width: 32, height: 26, border: "none", borderRadius: 0,
    background: "transparent", color: "inherit", fontSize: 10,
    cursor: "pointer", padding: 0,
};

const EDIT_BTN_MUTED: CSSProperties = {
    padding: "6px 14px",
    borderRadius: 8,
    border: "1px solid rgba(255,255,255,0.25)",
    background: "transparent",
    color: "#fff",
    fontSize: 13,
    cursor: "pointer",
};

const EDIT_BTN_PRIMARY: CSSProperties = {
    padding: "6px 16px",
    borderRadius: 8,
    border: "none",
    background: "#3B82F6",
    color: "#fff",
    fontSize: 13,
    fontWeight: 600,
    cursor: "pointer",
};

/** 长按菜单项。编辑是组件内置的，不必列在这里 */
export type CallSubtitleAction = {
    key: string;
    label: string;
    /** 删除这类危险操作用红色文字 */
    danger?: boolean;
    onSelect: () => void;
};

type CallSubtitleItemProps = {
    role: "user" | "assistant";
    text: string;
    bilingualClassName?: string;
    defaultExpanded?: boolean;
    /** 重听这一句。只给角色的话传（用户自己的话没有合成语音） */
    onReplay?: () => void;
    /** 这一句正在播放：按钮高亮 */
    replaying?: boolean;
    /** 长按菜单项（重新生成 / 删除）；为空时长按只弹「编辑」 */
    actions?: CallSubtitleAction[];
    /** 编辑提交。父组件负责改写聊天记录并同步字幕文本 */
    onEditSubmit?: (next: string) => void;
};

export function CallSubtitleItem({
    role,
    text,
    bilingualClassName,
    defaultExpanded,
    onReplay,
    replaying,
    actions,
    onEditSubmit,
}: CallSubtitleItemProps) {
    const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState("");
    const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pressStart = useRef<{ x: number; y: number } | null>(null);
    const editingRef = useRef(false);

    useEffect(() => { editingRef.current = editing; }, [editing]);

    const clearPress = useCallback(() => {
        if (pressTimer.current) { clearTimeout(pressTimer.current); pressTimer.current = null; }
        pressStart.current = null;
    }, []);

    useEffect(() => () => clearPress(), [clearPress]);

    const canOpenMenu = !!onEditSubmit || (!!actions && actions.length > 0);

    const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
        if (!canOpenMenu || editingRef.current) return;
        // 点在重听按钮上时不参与长按，否则按钮还没点完菜单就弹出来了
        if ((event.target as HTMLElement).closest("[data-call-subtitle-action]") ) return;
        const point = { x: event.clientX, y: event.clientY };
        pressStart.current = point;
        if (pressTimer.current) clearTimeout(pressTimer.current);
        pressTimer.current = setTimeout(() => {
            pressTimer.current = null;
            setMenuAt(point);
        }, LONG_PRESS_MS);
    }, [canOpenMenu]);

    const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
        const start = pressStart.current;
        if (!start) return;
        if (Math.abs(event.clientX - start.x) + Math.abs(event.clientY - start.y) > MOVE_SLOP) {
            clearPress();
        }
    }, [clearPress]);

    const beginEdit = useCallback(() => {
        setMenuAt(null);
        setDraft(text);
        setEditing(true);
    }, [text]);

    const submitEdit = useCallback(() => {
        const next = draft.trim();
        setEditing(false);
        if (next && next !== text) onEditSubmit?.(next);
    }, [draft, text, onEditSubmit]);

    if (editing) {
        return (
            <div className="call-subtitle" data-role={role}>
                <div style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%" }}>
                    <textarea
                        autoFocus
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        rows={Math.min(6, Math.max(2, draft.split("\n").length))}
                        style={{
                            width: "100%",
                            resize: "vertical",
                            borderRadius: 10,
                            border: "1px solid rgba(255,255,255,0.28)",
                            background: "rgba(0,0,0,0.35)",
                            color: "#fff",
                            padding: "8px 10px",
                            fontSize: 13.5,
                            lineHeight: 1.5,
                            fontFamily: "inherit",
                        }}
                    />
                    <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                        <button type="button" onClick={() => setEditing(false)} style={EDIT_BTN_MUTED}>取消</button>
                        <button type="button" onClick={submitEdit} style={EDIT_BTN_PRIMARY}>保存</button>
                    </div>
                </div>
            </div>
        );
    }

    // 角色字幕里单独成行的动描也拆出来，跟聊天页保持一致；用户的话整条不拆。
    const segments = ACTION_NARRATION_SPLIT && role === "assistant" ? splitActionNarration(text) : [];
    const hasAction = segments.some((segment) => segment.type === "action");

    // 菜单落点：贴着长按处，但不能超出视口（下缘不够就往上翻）
    const vw = typeof window !== "undefined" ? window.innerWidth : 360;
    const vh = typeof window !== "undefined" ? window.innerHeight : 640;
    const menuLeft = menuAt ? Math.min(Math.max(8, menuAt.x), Math.max(8, vw - MENU_WIDTH - 8)) : 0;
    const menuTop = menuAt ? Math.min(Math.max(8, menuAt.y), Math.max(8, vh - 190)) : 0;

    return (
        <>
            <div
                className={`call-subtitle ${hasAction ? "call-subtitle-stacked" : ""}`}
                data-role={role}
                style={{ position: "relative", width: onReplay ? "100%" : undefined, boxSizing: "border-box", display: "flex", flexDirection: "column", touchAction: canOpenMenu ? "pan-y" : undefined }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={clearPress}
                onPointerCancel={clearPress}
                onContextMenu={(e) => { if (canOpenMenu) e.preventDefault(); }}
            >
                {hasAction ? segments.map((segment, index) => (
                    segment.type === "action" ? (
                        <div key={`action-${index}`} className="call-subtitle-action">{segment.text}</div>
                    ) : (
                        <div key={`speech-${index}`} className="call-subtitle-speech">
                            <BilingualTextBlock
                                text={segment.text}
                                mode="plain"
                                className={bilingualClassName}
                                defaultExpanded={defaultExpanded}
                            />
                        </div>
                    )
                )) : (
                    <BilingualTextBlock
                        text={text}
                        mode="plain"
                        className={bilingualClassName}
                        defaultExpanded={defaultExpanded}
                    />
                )}
                {onReplay && stripActionsForSpeech(text).trim() && (
                    <button
                        type="button"
                        data-call-subtitle-action=""
                        onClick={(e) => { e.stopPropagation(); onReplay(); }}
                        aria-label={replaying ? "正在重听" : "重听这一句"}
                        title={replaying ? "正在重听" : "重听这一句"}
                        style={{ ...REPLAY_BTN, opacity: replaying ? 0.6 : 0.35 }}
                    >
                        <span aria-hidden>▶</span>
                    </button>
                )}
            </div>

            {menuAt && typeof document !== "undefined" && createPortal(
                <div
                    data-call-subtitle-menu=""
                    onPointerDown={(e) => e.stopPropagation()}
                    style={{ position: "fixed", inset: 0, zIndex: 300 }}
                    onClick={() => setMenuAt(null)}
                >
                    <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                            position: "absolute",
                            left: menuLeft,
                            top: menuTop,
                            width: MENU_WIDTH,
                            padding: 6,
                            borderRadius: 14,
                            background: "rgba(24,24,30,0.96)",
                            backdropFilter: "blur(12px)",
                            boxShadow: "0 10px 30px rgba(0,0,0,0.5)",
                            border: "1px solid rgba(255,255,255,0.1)",
                        }}
                    >
                        {onEditSubmit && (
                            <button type="button" style={MENU_ITEM} onClick={beginEdit}>编辑这一句</button>
                        )}
                        {(actions ?? []).map((action) => (
                            <button
                                key={action.key}
                                type="button"
                                style={{ ...MENU_ITEM, ...(action.danger ? { color: "#FF6B6B" } : {}) }}
                                onClick={() => { setMenuAt(null); action.onSelect(); }}
                            >
                                {action.label}
                            </button>
                        ))}
                    </div>
                </div>,
                document.body,
            )}
        </>
    );
}

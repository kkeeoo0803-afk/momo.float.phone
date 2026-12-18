// 通话本地空间人声使用 Web Audio HRTF，路线解析与试听共用同一渲染。

import { EAR_RADIUS, NEAR_RADIUS, extractSpatialRoute, spatialTimeline, type SpatialPoint } from "./spatial-route";

export type BinauralPlace = "left" | "right" | "behind" | "front";

let _cursor: BinauralPlace = Math.random() < 0.5 ? "left" : "right";

/**
 * 每句话抽一个位置。大体贴在同一侧，偶尔换边、偶尔绕到脑后，
 * 避免「每句都瞬移」听上去像剪辑出错；也避免永远不动像固定音源。
 */
export function pickPlace(): BinauralPlace {
    const r = Math.random();
    if (r < 0.55) return _cursor;                       // 留在原地
    if (r < 0.85) {                                     // 换到另一只耳朵
        _cursor = _cursor === "left" ? "right" : "left";
        return _cursor;
    }
    return "behind";                                    // 临时绕到脑后，右侧不变，下一句回来
}

// Shared route planning for local HRTF playback.

export const ALL_PLACES: BinauralPlace[] = ["front", "left", "behind", "right"];

const PLACE_BY_WORD: Record<string, BinauralPlace> = {
    面前: "front", 正前: "front", 正面: "front", 跟前: "front", 前方: "front", 正前方: "front",
    左前方: "left", 左前: "left", 左后方: "left", 左后: "left",
    右前方: "right", 右前: "right", 右后方: "right", 右后: "right",
    左耳: "left", 左边: "left", 左侧: "left", 左手边: "left",
    右耳: "right", 右边: "right", 右侧: "right", 右手边: "right",
    脑后: "behind", 身后: "behind", 背后: "behind", 后面: "behind",
    后脑勺: "behind", 正后方: "behind",
};

const PLACE_WORDS = Object.keys(PLACE_BY_WORD).sort((a, b) => b.length - a.length).join("|");
const NEAR_WORDS = "贴近|靠近|凑近|挨近|耳边";
const FAR_WORDS = "退开|远离|飘远|拉远";
const ARROW = "→|-＞|->|—>|＞|>|绕到|滑到|移到|转到|走到|到";
// @面前贴近→左耳→右耳  （可以用全角＠；箭号前后空格随意）
const ROUTE_TAG_RE = new RegExp(
    `[@＠]\\s*((?:${PLACE_WORDS})(?:${NEAR_WORDS}|${FAR_WORDS})?` +
    `(?:\\s*(?:${ARROW})\\s*(?:${PLACE_WORDS})(?:${NEAR_WORDS}|${FAR_WORDS})?)*)`,
);
const TOKEN_RE = new RegExp(`(${PLACE_WORDS})|(${NEAR_WORDS})|(${FAR_WORDS})`, "g");

export type CallNearHint = "near" | "approach" | "far" | null;

/**
 * 从这句话里取出「@位置」走位标记，并从要朗读的文字里删掉——
 * 不然 TTS 会把「左耳右耳」也念出来，字幕里也会多一串符号。
 * 没写标记就返回空路线（=沿用老的随机贴耳）。
 */
/**
 * 没写 @标记 时，从台词本身判断远近。
 * 「贴到你耳边」「凑近一点」「在我耳边说」这种句子以前完全没人读，
 * 于是贴耳效果从来没触发过——用户听到的就是「没有贴耳的声音」。
 */
const NEAR_TEXT_RE = /(?:耳边|耳畔|贴着|贴近|贴紧|贴耳|贴[左右]耳|耳语)/;
const APPROACH_TEXT_RE = /(?:凑近|靠近|挨近|低语|气声|悄悄话)/;
const FAR_TEXT_RE = /(?:退开|退远|离远|拉开|远远地|远远的|老远)/;

export function inferNearFromText(text: string): CallNearHint {
    if (FAR_TEXT_RE.test(text)) return "far";
    if (NEAR_TEXT_RE.test(text)) return "near";
    if (APPROACH_TEXT_RE.test(text)) return "approach";
    return null;
}

/** 试听用：把「上一句停在哪儿」清掉，让下一句直接从指定方位开始 */
export function resetCallRoute() {
    _lastPlace = null;
    _pinned = null;
    _pinLeft = 0;
}

export function takeRouteTag(text: string): { text: string; route: BinauralPlace[]; near: CallNearHint; points: SpatialPoint[] } {
    const spatial = extractSpatialRoute(text);
    if (spatial.points.length) return { text: spatial.text, route: spatial.points.map(p => placeOfAngle(p.angle)), near: null, points: spatial.points };
    const m = text.match(ROUTE_TAG_RE);
    // 没写标记不代表角色不想控制方向：退一步从台词里的动作词读方位。
    if (!m) return { text, route: inferRouteFromText(text), near: inferNearFromText(text), points: [] };
    const route: BinauralPlace[] = [];
    let near: CallNearHint = null;
    for (const tok of m[1].match(TOKEN_RE) || []) {
        const place = PLACE_BY_WORD[tok];
        if (place) {
            if (route[route.length - 1] !== place) route.push(place);
        } else if (tok) {
            near = FAR_WORDS.split("|").includes(tok) ? "far" : "near";
        }
    }
    if (!near) near = inferNearFromText(text);
    const cleaned = (text.slice(0, m.index) + text.slice((m.index || 0) + m[0].length)).replace(/[ \t]{2,}/g, " ").trim();
    return { text: cleaned, route, near, points: [] };
}

/**
 * 角色不一定写 @位置（自带预设里那一条是「可选」，用户自己导入的角色卡里
 * 根本没有），所以再从台词本身的动作词里读一遍方位。
 *
 * 老版本只认「凑/贴/靠/绕/走/移/挪/转/滑/退/站/坐/蹲/趴」+ 方位，于是
 * 「我到你左边了」「我在你左边」「换到左边去」「往你右边挪了挪」全被漏掉；
 * 漏掉之后声音就停在上一句那一侧——用户听到的正是「说左边，声音跑右边」。
 *
 * 现在补三件事：
 *   1) 「到/在/来/去/往/向/朝/换/从」也算移动词（口语里最常用的就是这几个）；
 *   2) 动词和方位之间允许夹「着你/您的/过了」这类连接词；
 *   3) 「左边一点」「右边过去」这种方位在前、动作在后的说法也认。
 * 仍然不认同光秃秃的「左边」（「你左边那个人是谁」不该把声音拽走），
 * 方位后面跟的必须是明确的移动词或「一点/那边」。
 */
const PLACE_ALT = Object.keys(PLACE_BY_WORD)
    .sort((a, b) => b.length - a.length)
    .join("|");
const MOVE_VERB = "凑|贴|靠|绕|走|移|挪|转|滑|退|站|坐|蹲|趴|来|到|往|向|朝|去|换|从|扑|钻|爬|跟|偏|蹲到|凑到|贴到|走到|移到|挪到";
// 动词在前：我到你左边 / 坐到你左边 / 换到左边去 / 从你右边 / 来我左边
const MOVE_TO_PLACE_RE = new RegExp(
    `(?:${MOVE_VERB})(?:近|到|向|往|过|回|了|来|去|上|下|着|跟)*(?:你|您|我|咱)?的?(${PLACE_ALT})`,
    "g",
);
// 「在+人称+方位」：「我在你左边」——「在」不能当普通移动词，
// 否则「现在左边没人」也会把声音拽过去，所以单开一条，必须带人称。
const AT_PLACE_RE = new RegExp(`在(?:你|您|我|咱)的?(${PLACE_ALT})`, "g");
// 方位在前：左边一点 / 右边过去 / 左耳凑近
const PLACE_THEN_MOVE_RE = new RegExp(
    `(${PLACE_ALT})(?:一点|点儿|那边|这边|过去|过来|靠|凑|贴|挪|移|走|转|绕|退)`,
    "g",
);

function placeOfWord(w: string): BinauralPlace {
    return PLACE_BY_WORD[w]
        ?? (w.includes("左") ? "left" : w.includes("右") ? "right" : "front");
}

export function inferRouteFromText(text: string): BinauralPlace[] {
    const hits: { at: number; place: BinauralPlace }[] = [];
    for (const re of [MOVE_TO_PLACE_RE, AT_PLACE_RE, PLACE_THEN_MOVE_RE]) {
        for (const m of text.matchAll(re)) {
            if (!m[1]) continue;
            hits.push({ at: m.index ?? 0, place: placeOfWord(m[1]) });
        }
    }
    hits.sort((a, b) => a.at - b.at);
    const route: BinauralPlace[] = [];
    for (const h of hits) {
        if (route[route.length - 1] !== h.place) route.push(h.place);
        if (route.length >= 3) break;
    }
    return route;
}

/** 上一句停在哪儿——下一句要从这里接着走，不能又归零重来 */
let _lastPlace: BinauralPlace | null = null;

/** 顺时针一圈：正面 0° → 右 270° → 脑后 180° → 左 90° */
const ORBIT: BinauralPlace[] = ["front", "right", "behind", "left"];

/**
 * 没写 @位置 时，本句自己走一小段：从上一句停的地方接着走，
 * 顺时针或逆时针跨 1~3 个点位。
 * 以前这里回退成「单点」——每句都同一个位置，听上去就是死死粘在右边，
 * 这也是「立体人声只有右边一种、不绕」的真正原因。
 */
function walkFrom(start: BinauralPlace): BinauralPlace[] {
    const idx = Math.max(0, ORBIT.indexOf(start));
    const dir = Math.random() < 0.5 ? 1 : -1;
    const plan: BinauralPlace[] = [start];
    // 一次只挪一格：以前 1~3 格，短句里就能转半圈，听上去像风扇。
    const next = ORBIT[(((idx + dir) % 4) + 4) % 4];
    if (next !== start) plan.push(next);
    return plan;
}

/** 角色明确说了方位后，接下来几句钉在那儿，不再自己乱走 */
let _pinned: BinauralPlace | null = null;
let _pinLeft = 0;

/**
 * 本句实际要走的路线。
 * 硬规则：角色一旦说了方位，那就是命令 —— 本句必须落到那儿，
 * 而且之后几句原地待着，不允许“自动寻路”把它偷走。
 * 只有角色没指定的句子，才允许缓慢挪动（大多数句原地不动）。
 */
export function planCallRoute(route: BinauralPlace[]): BinauralPlace[] {
    const asked = route.filter((p, i) => route[i - 1] !== p);
    if (asked.length > 0) {
        _pinned = asked[asked.length - 1];
        _pinLeft = 4;
        let plan = asked;
        if (_lastPlace && plan[0] !== _lastPlace) plan = [_lastPlace, ...plan];
        _lastPlace = plan[plan.length - 1];
        return plan;
    }
    if (_pinned && _pinLeft > 0) {
        _pinLeft -= 1;
        const plan = _lastPlace && _lastPlace !== _pinned ? [_lastPlace, _pinned] : [_pinned];
        _lastPlace = _pinned;
        return plan;
    }
    _pinned = null;
    // 没写标记：大部分句子原地不动，偶尔挪一格，整场听下来是慢慢挪而不是画圈。
    const stay = !_lastPlace || Math.random() < 0.62;
    let plan = stay ? [_lastPlace ?? pickPlace()] : walkFrom(_lastPlace!).slice(-1);
    // 接上上一句的位置：跨句也是滑过去的，不会“新句子又从头开始”
    if (_lastPlace && plan[0] !== _lastPlace) plan = [_lastPlace, ...plan];
    _lastPlace = plan[plan.length - 1];
    return plan;
}

/** 纯逻辑：把路线拆成「每一段从哪个通道淡到哪个通道」，方便单测 */
// 与服务端 HALF_TURN=6s（180°/6s）同口径；但听感上 30°/s 仍然像风扇，
// 真实的人在你身边绕，一秒最多也就挪十几度。
const ANGLE: Record<BinauralPlace, number> = { front: 0, left: 90, behind: 180, right: 270 };
const DEG_PER_SEC = 18;

export function routeSegments(plan: BinauralPlace[], dur: number) {
    return angleSegments(plan.map((p) => ANGLE[p]), dur);
}

/**
 * 数值版分段：直接给角度（0–360，0 正前、90 左），不让调用方被四个名字卡住。
 * 试听面板拖到 37° 就走这条。
 */
export function angleSegments(angles: number[], dur: number) {
    const segs: { from: number; to: number; t0: number; t1: number }[] = [];
    if (angles.length === 0) return segs;
    const total = Math.max(0.05, dur);
    if (angles.length === 1) {
        segs.push({ from: angles[0], to: angles[0], t0: 0, t1: total });
        return segs;
    }
    const legs: number[] = [];
    let natural = 0;
    for (let i = 0; i < angles.length - 1; i++) {
        let d = Math.abs(angles[i] - angles[i + 1]) % 360;
        if (d > 180) d = 360 - d;                   // 走短的那一边
        const s = Math.max(1.4, d / DEG_PER_SEC);
        legs.push(s);
        natural += s;
    }
    const scale = natural > total ? total / natural : 1;
    let t = 0;
    for (let i = 0; i < angles.length - 1; i++) {
        const span = Math.max(0.05, legs[i] * scale);
        segs.push({ from: angles[i], to: angles[i + 1], t0: t, t1: Math.min(total, t + span) });
        t += span;
    }
    return segs;
}

export type MorphChain = {
    input: AudioNode;
    output: AudioNode;
    /** 在 when 之后的 dur 秒内，沿 route 走完并把远近收到 near。
     *  route 里既能放四个名字，也能直接放角度（0–360，0 正前、90 左）。 */
    schedule: (route: RouteStep[], near: CallNearHint, when: number, dur: number) => void;
    dispose: () => void;
};

export type RouteStep = BinauralPlace | number | SpatialPoint;

// Use Chromium's measured HRTF set at fixed directions. Crossfade adjacent
// directions without moving HRTF delay lines while speech is playing.
function angleOf(place: BinauralPlace): number { return ANGLE[place]; }
function toAngle(step: RouteStep): number { return typeof step === "number" ? step : typeof step === "object" ? step.angle : angleOf(step); }
export function placeOfAngle(angle: number): BinauralPlace {
    const a = ((angle % 360) + 360) % 360;
    return a < 45 || a >= 315 ? "front" : a < 135 ? "left" : a < 225 ? "behind" : "right";
}

/** Extra interaural level difference relative to the ordinary 80 cm HRTF.
 * Approximate the ears as 17.5 cm apart. This stage adjusts only the opposite ear.
 * The direction-only HRTF already supplies the arrival-time difference. */
export function nearFieldBalance(side: number, radius: number): [number, number] {
    if (radius >= 0.8 || Math.abs(side) < 1e-8) return [1, 1];
    const ear = 0.0875;
    const ratio = (r: number) => {
        const common = r * r + ear * ear;
        const offset = 2 * r * ear * Math.min(1, Math.abs(side));
        return Math.sqrt((common - offset) / (common + offset));
    };
    const farEar = Math.min(1, ratio(Math.max(radius, EAR_RADIUS)) / ratio(0.8));
    return side > 0 ? [1, farEar] : [farEar, 1];
}

/** A close-mic timbre cue, not a measured near-field HRTF. Fade it in only
 * on the ear facing the source, inside the last 6 cm of the approach.
 * Use a single serial path so there is no delayed duplicate of the voice. */
export function earFocus(side: number, radius: number): [number, number] {
    const t = Math.max(0, Math.min(1, (NEAR_RADIUS - radius) / (NEAR_RADIUS - EAR_RADIUS)));
    const focus = t * t * (3 - 2 * t) * side * side;
    return side > 0 ? [focus, 0] : [0, focus];
}

export async function createMorphChain(ctx: AudioContext): Promise<MorphChain | null> {
    const mono = ctx.createGain();
    mono.channelCount = 1;
    mono.channelCountMode = "explicit";
    mono.channelInterpretation = "speakers";
    const directionalMix = ctx.createGain();
    const directions: { panner: PannerNode; gain: GainNode; angle: number }[] = [];
    const direction = (angle: number) => {
        let slot = directions.find(item => item.angle === angle);
        if (slot) return slot;
        const panner = ctx.createPanner();
        panner.panningModel = "HRTF";
        panner.rolloffFactor = 0;
        panner.distanceModel = "inverse";
        const theta = angle * Math.PI / 180;
        // Positions stay fixed for the lifetime of this render. Near-field
        // distance is handled by the serial filters, not moving delay lines.
        panner.positionX.value = -Math.sin(theta);
        panner.positionY.value = 0;
        panner.positionZ.value = -Math.cos(theta);
        const gain = ctx.createGain();
        gain.gain.value = 0;
        mono.connect(panner);
        panner.connect(gain);
        gain.connect(directionalMix);
        slot = { panner, gain, angle };
        directions.push(slot);
        return slot;
    };
    const output = ctx.createGain();
    output.gain.value = 0.72;
    const split = ctx.createChannelSplitter(2);
    const merge = ctx.createChannelMerger(2);
    const ears = [ctx.createBiquadFilter(), ctx.createBiquadFilter()];
    const warmth = [ctx.createBiquadFilter(), ctx.createBiquadFilter()];
    const presence = [ctx.createBiquadFilter(), ctx.createBiquadFilter()];
    const balance = [ctx.createGain(), ctx.createGain()];
    directionalMix.connect(split);
    ears.forEach((filter, i) => {
        filter.type = "lowpass";
        filter.Q.value = 0.707;
        filter.frequency.value = 20000;
        split.connect(filter, i);
        warmth[i].type = "lowshelf";
        warmth[i].frequency.value = 480;
        warmth[i].gain.value = 0;
        presence[i].type = "peaking";
        presence[i].frequency.value = 3300;
        presence[i].Q.value = 0.85;
        presence[i].gain.value = 0;
        filter.connect(warmth[i]);
        warmth[i].connect(presence[i]);
        presence[i].connect(balance[i]);
        balance[i].connect(merge, 0, i);
    });
    merge.connect(output);
    return {
        input: mono, output,
        dispose() { for (const node of [mono, directionalMix, ...directions.flatMap(slot => [slot.panner, slot.gain]), split, ...ears, ...warmth, ...presence, ...balance, merge, output]) node.disconnect(); },
        schedule(route, near, when, dur) {
            const radius = near === "near" ? EAR_RADIUS : near === "approach" ? NEAR_RADIUS : near === "far" ? 2 : 0.8;
            const points = route.length ? route.map(step => typeof step === "object" ? step : { angle: toAngle(step), distance: radius }) : [{ angle: 0, distance: radius }];
            const now = Math.max(when, ctx.currentTime);
            // Listener looks toward -Z. Positive route angles are to the left.
            const position = (angle: number, radius: number, time: number, initial: boolean) => {
                const theta = angle * Math.PI / 180;
                // Near-ear head shadow changes the opposite ear's spectrum.
                const side = Math.sin(theta);
                const focus = earFocus(side, radius);
                const automate = (param: AudioParam, value: number) => {
                    if (initial) param.setValueAtTime(value, time);
                    else param.linearRampToValueAtTime(value, time);
                };
                const levels = nearFieldBalance(side, radius);
                ears.forEach((filter, ear) => {
                    automate(warmth[ear].gain, 1.5 * focus[ear]);
                    automate(presence[ear].gain, -1.5 * focus[ear]);
                    automate(balance[ear].gain, levels[ear]);
                    const opposite = Math.max(0, ear === 0 ? -side : side);
                    const proximity = Math.max(0, Math.min(1, (0.8 - radius) / (0.8 - NEAR_RADIUS)));
                    const distantCutoff = 20000 * Math.pow(0.375, Math.max(0, Math.min(1, (radius - 0.8) / 1.2)));
                    const cutoff = distantCutoff * Math.pow(0.12, opposite * proximity);
                    automate(filter.frequency, cutoff);
                });
                const azimuth = ((angle % 360) + 360) % 360;
                const low = Math.floor(azimuth / 15) * 15;
                const high = (low + 15) % 360;
                const fraction = (azimuth - low) / 15;
                direction(low);
                if (fraction > 1e-8) direction(high);
                for (const slot of directions) {
                    const weight = slot.angle === low ? 1 - fraction : slot.angle === high ? fraction : 0;
                    automate(slot.gain.gain, weight);
                }
            };
            directions.forEach(slot => slot.gain.gain.cancelScheduledValues(now));
            ears.forEach(filter => filter.frequency.cancelScheduledValues(now));
            [...balance, ...warmth, ...presence].forEach(node => node.gain.cancelScheduledValues(now));
            const timeline = spatialTimeline(points, dur);
            // Create all needed fixed HRTFs before scheduling their gain ramps.
            // Otherwise a newly created direction would ramp in from time zero.
            for (let leg = 1; leg < timeline.length; leg++) {
                const from = timeline[leg - 1], to = timeline[leg];
                const delta = ((to.point.angle - from.point.angle) % 360 + 540) % 360 - 180;
                const steps = Math.max(1, Math.ceil((to.time - from.time) / 0.025));
                for (let i = 0; i <= steps; i++) {
                    const f = i / steps, smooth = f * f * (3 - 2 * f);
                    const angle = ((from.point.angle + delta * smooth) % 360 + 360) % 360;
                    const low = Math.floor(angle / 15) * 15;
                    direction(low);
                    direction((low + 15) % 360);
                }
            }
            // Initialize all direction gains before the source starts.
            position(points[0].angle, points[0].distance, ctx.currentTime, true);
            position(points[0].angle, points[0].distance, now, true);
            for (let leg = 1; leg < timeline.length; leg++) {
                const from = timeline[leg - 1], to = timeline[leg];
                const delta = ((to.point.angle - from.point.angle) % 360 + 540) % 360 - 180;
                const span = to.time - from.time;
                if (delta === 0 && from.point.distance === to.point.distance) {
                    // Anchor the end of a hold so the next ramp cannot start early.
                    position(to.point.angle, to.point.distance, now + to.time, false);
                    continue;
                }
                const steps = Math.max(1, Math.ceil(span / 0.025));
                for (let i = 1; i <= steps; i++) {
                    const f = i / steps, smooth = f * f * (3 - 2 * f);
                    position(from.point.angle + delta * smooth,
                        from.point.distance + (to.point.distance - from.point.distance) * smooth,
                        now + from.time + span * f, false);
                }
            }
        },
    };
}

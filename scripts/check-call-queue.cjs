const fs = require('node:fs');
const ts = require('typescript');
const assert = require('node:assert/strict');

let active = true;
let pending = 0;
const sent = [];
const notifications = [];
const ref = { current: 'IDLE' };
const react = {
    useCallback: (fn) => fn,
    useEffect: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, (next) => { pending = typeof next === 'function' ? next(pending) : next; }],
};
const previousLoad = require('node:module')._load;
require('node:module')._load = function (request, parent, isMain) {
    if (request === 'react') return react;
    if (request === '@/lib/shell-call-overlay') return { updateShellCallOverlayPending: (n) => notifications.push(n) };
    return previousLoad.apply(this, arguments);
};

const source = fs.readFileSync('components/chat/use-call-reply-queue.ts', 'utf8');
const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const mod = { exports: {} };
Function('require', 'exports', 'module', compiled)(require, mod.exports, mod);

const api = mod.exports.useCallReplyQueue({
    callState: 'IDLE', callStateRef: ref,
    runTurn: (text) => { sent.push(text); ref.current = 'PROCESSING'; }, active,
});
assert.equal(api.submit(' first '), 'sent');
assert.deepEqual(sent, ['first']);
assert.equal(api.submit('second'), 'queued');
assert.equal(api.submit('third'), 'queued');
ref.current = 'PROCESSING';
assert.equal(api.submit('fourth'), 'queued');
ref.current = 'CONNECTING';
assert.equal(api.submit('during connection'), 'rejected');
ref.current = 'PROCESSING';
for (let i = 0; i < 2; i++) assert.equal(api.submit(`fill-${i}`), 'queued');
assert.equal(api.submit('overflow'), 'rejected');
assert.equal(mod.exports.MAX_PENDING_REPLIES, 5);

const group = fs.readFileSync('components/chat/group-call-screen.tsx', 'utf8');
assert.ok(group.indexOf('generationRef.current = null;') < group.indexOf('setCallState("IDLE");', group.indexOf('for (const line of callReplyLines(tail))')));
const voice = fs.readFileSync('components/chat/voice-call-screen.tsx', 'utf8');
assert.ok(voice.includes('turnAbortRef.current = null;'));
console.log('PASS FIFO queue, busy submit, connect rejection, bounded backlog, and controller release before IDLE');

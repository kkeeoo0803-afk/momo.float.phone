// Offline call parsing, streaming and end-to-end memory assembly. No external APIs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const noop = () => [];
const fallback = new Proxy({}, { get: () => noop });
function load(name, deps = {}) {
    const file = path.join(__dirname, '../lib', name + '.ts');
    const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const exports = {};
    Function('require', 'exports', js)(id => deps[id] || fallback, exports);
    return exports;
}
const states = load('state-value-parser');
const rich = load('rich-message-parser', {
    './state-value-parser': states,
    './action-parser': { stripActionShells: s => s },
    './text-tool-protocol': { stripTextToolDirectives: s => s },
});
const { parseCallResponse, splitCallResponse } = load('call-response', { './rich-message-parser': rich });
const { callReplyLines, createCallSentencePublisher } = load('call-speech');
const messages = [];
function record(sessionId, raw, senderCharacterId = 'a', extra = {}) {
    const parsed = parseCallResponse(raw, []);
    const content = parsed.parts.map(p => p.content).join('');
    assert.doesNotMatch(content, /秘密|内心/);
    messages.push({ id: String(messages.length), sessionId, senderCharacterId, senderName: senderCharacterId,
        role: 'assistant', origin: 'call', createdAt: new Date(1700000000000 + messages.length * 1000).toISOString(),
        content, innerMonologue: parsed.innerMonologue, ...extra });
}
record('d', '我在。[内心]秘密一。好高兴。[/内心]');
record('d', '[内心]秘密二[/内心]');
record('g', '大家好。[内心独白]秘密三[/内心独白]');
record('g', '【内心】秘密四【/内心】');
record('g', '听见了。[内心]秘密五[/内心]', 'b');
record('d', '普通对话[内心]秘密六[/内心]', 'a', {origin: 'chat'});
record('g', '[内心]秘密七[/内心]', 'a', {isRetracted: true});
for (const [sessionId, content, origin] of [['d','语音通话已结束','call'],['d','视频通话已结束','call'],['d','[我挂断了视频通话]'],['g','[群视频通话已结束](时长 01:23)'],['g','[我向群聊发起了语音通话]']]) {
    record(sessionId, '', 'a', {content, role:'user', origin});
}
record('d', '刚才显示语音通话已结束，怎么回事？');
const keys = load('native-timeline-key');
const kv = { kvGet: () => null, registerDynamicPrefix() {} };
const deletions = load('memory-source-deletions', { './native-timeline-key': keys, './kv-db': kv });
const storage = {
    loadChatAppSettings: () => ({timeAware:false}),
    loadChatSessions: () => [{id:'d',contactId:'a'}, {id:'g',isGroup:true,groupName:'朋友',participantIds:['a','b']}],
    loadChatMessages: id => messages.filter(m => m.sessionId === id),
    isSystemInstructionMessage: () => false, isReadingDiscussMessage: () => false,
};
const sources = {};
let saved, prompt;
const memory = {
    loadMemoryConfig: () => ({summarizationPrompt:'{{events}}', shortTermAllowedSources:sources, maxLongTermEntries:100}),
    saveMemoryEntry: e => { saved = e; }, loadMemoryEntries: noop, setLastSummarizedTimestamp: noop,
    resetEventCounter: noop, incrementCoreMemoryCounter: noop,
};
const assembler = load('short-term-assembler', {
    './memory-speaker': load('memory-speaker', {'./kv-db':kv}),
    './native-timeline-key': keys, './kv-db': kv, './memory-source-deletions': deletions,
    './short-term-memory-records': load('short-term-memory-records', {'./native-timeline-key':keys, './memory-source-deletions':deletions, './kv-db':kv}),
    './chat-storage': storage, './memory-storage':memory,
    './character-storage': { loadCharacters: () => [{id:'a',name:'甲'}, {id:'b',name:'乙'}] },
    './settings-storage': { resolveUserIdentity: () => ({name:'我'}) },
    './chat-scope-storage': {resolveChatAccountUserIdentity: () => ({name:'我'})},
    './prompt-sanitizer': load('prompt-sanitizer', {'./state-value-parser':states}),
    './prompt-time': load('prompt-time', {'./chat-storage':storage}),
    './facing-storage': {loadFacingSettings:()=>({characters:{}}),loadFacingMeetings:noop},
});
const summary = load('memory-summarizer', {
    './short-term-assembler':assembler, './memory-storage':memory, './native-timeline-key':keys,
    './memory-source-deletions':deletions, './settings-storage':{resolveAuxiliaryApiConfig:()=>({})},
    './api-helpers': {simpleLLMCall: async (_, rows) => {prompt = rows[0].content; return {content:'记住了这通电话'};}},
});
(async () => {
    const raw = '早上好。\n[内心]秘密。\n还有秘密。[/内心]';
    assert.equal(callReplyLines(raw).length, 1);
    const spoken = [];
    const stream = createCallSentencePublisher(line => spoken.push(line));
    for (const ch of raw) await stream.push(ch);
    assert.equal(spoken.join('').trim(), '早上好。');
    assert.equal(splitCallResponse('好。[内心]秘密[HANGUP]').text, '好。');
    assert.equal(parseCallResponse('[内心]秘密[/内心]', []).parts.length, 0);
    const normal = assembler.loadNativeTimeline('a');
    assert.doesNotMatch(JSON.stringify(normal), /秘密|心理活动|挂断了|时长|发起了/);
    assert.ok(normal.some(e => e.content.includes('刚才显示语音通话已结束')));
    const b = assembler.loadNativeTimeline('b', {forMemorySummary:true});
    assert.match(JSON.stringify(b), /秘密五/);
    assert.doesNotMatch(JSON.stringify(b), /秘密[一二三四]/);
    assert.ok((await summary.runSummarizationPipeline('a','甲',{force:true})).success);
    for (const mark of '一二三四') assert.ok(prompt.includes('秘密'+mark));
    assert.doesNotMatch(prompt, /秘密[五六七]|挂断了|时长|发起了/);
    assert.equal(saved.characterId, 'a');
    assert.equal(saved.content, '记住了这通电话');
    assert.equal(saved.sourceMessageIds.length, 7);
    sources.group_chat = false;
    assert.ok((await summary.runSummarizationPipeline('a','甲',{force:true})).success);
    assert.doesNotMatch(prompt,/秘密[三四五]/);
    assert.match(prompt,/秘密二/);
    const room = fs.readFileSync(path.join(__dirname,'../components/chat/chat-room.tsx'),'utf8');
    assert.match(room, /m\.origin === "call" && !isCallSysMsg\(m\)/);
    console.log('Call memory isolation and summary checks passed');
})().catch(error => {console.error(error); process.exitCode = 1;});

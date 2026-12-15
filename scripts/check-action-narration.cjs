const fs = require('node:fs');
const ts = require('typescript');
const assert = require('node:assert/strict');
const exportsObject = {};
Function('exports', ts.transpileModule(fs.readFileSync('lib/action-narration.ts', 'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(exportsObject);
const split = exportsObject.splitActionNarrationText;
assert.deepEqual(split('早安。\n（把杯子递给你）\n喝点水。'), [{type:'speech',text:'早安。'},{type:'action',text:'把杯子递给你'},{type:'speech',text:'喝点水。'}]);
for (const text of ['（这只是补充）你好。', '```js\n(foo)\n```', '`(foo)`', 'Hello | 你好', '**很重要**', '（未闭合']) assert.ok(split(text).every(item=>item.type==='speech'), text);
assert.equal(split('（轻轻抬手', true)[0].type, 'action');
assert.equal(split('（轻轻抬手）', true)[0].type, 'action');
assert.deepEqual(split('(点头)\n*轻轻笑了笑*').map(item=>item.type), ['action','action']);
assert.equal(split('（'+ '轻'.repeat(250)+'）')[0].type,'action');
const room=fs.readFileSync('components/chat/chat-room.tsx','utf8');
assert.equal((room.match(/splitActionNarrationText\(segText, isTyping\)/g)||[]).length,2);
assert.ok(room.includes('data-narration={stackedBubble || undefined}'));
assert.ok(room.includes('data-action-narration'));
const css=fs.readFileSync('styles/chat.css','utf8');
assert.ok(css.includes('.chat-msg-wrapper[data-action-narration] .chat-bubble-stacked[data-narration]::before'));
assert.ok(css.includes('.chat-msg-wrapper[data-action-narration] .chat-msg-avatar'));
assert.ok(css.includes('.chat-msg-wrapper[data-action-narration] .chat-group-sender-name'));
for (const kind of ['voice','group']) {
 const source=fs.readFileSync(`components/chat/${kind}-call-screen.tsx`,'utf8');
 assert.ok(!source.includes('useCallBargeIn'));
 assert.ok(!source.includes('interrupt:'));
 assert.ok(!source.includes('false && interimText'));
 assert.ok(source.includes('replyQueue.submit(text) !== "rejected"'));
 assert.ok(source.includes('caption={caption}'));
}
console.log('PASS narration splitting, partial streaming, long action lines, code and inline parentheses safety, group/single preview, unboxed CSS, call queue and caption wiring');

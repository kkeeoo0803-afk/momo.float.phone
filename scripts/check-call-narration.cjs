const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
function load(file, dependencies = {}) {
    const exports = {};
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    new Function('exports', 'require', code)(exports, id => dependencies[id] || {});
    return exports;
}
const speech = load('lib/speech-text.ts', { './spatial-route': { extractSpatialRoute: text => ({ text }) } });
const narration = load('lib/action-narration.ts');
for (const text of ['「(下唇的小钢珠（银色的）抵了下齿尖)」', '（她微笑）', '*低头*', '[内心]没有说出口[/内心]']) assert.equal(speech.stripActionsForSpeech(text), '');
assert.equal(speech.stripActionsForSpeech('你好（低头微笑）晚安'), '你好晚安');
assert.equal(speech.stripActionsForSpeech('这是函数 f(x) 的值'), '这是函数 f(x) 的值');
assert.equal(speech.stripActionsForSpeech('Hello (你好)'), 'Hello (你好)');
assert.deepEqual(narration.splitActionNarrationText('「(她（轻轻地）低头)」\n你好'), [{ type: 'action', text: '她（轻轻地）低头' }, { type: 'speech', text: '你好' }]);
assert.equal(narration.splitActionNarrationText('```\n（示例）\n```')[0].type, 'speech');
const screen = fs.readFileSync('components/chat/voice-call-screen.tsx', 'utf8');
assert.match(screen, /const text = stripActionsForSpeech\(stripBilingualForSpeech/);
assert.match(fs.readFileSync('components/chat/call-subtitle-item.tsx', 'utf8'), /onReplay && stripActionsForSpeech\(text\)/);
console.log('PASS quoted and nested actions, silent thoughts, translations, replay filtering and action-only playback controls');

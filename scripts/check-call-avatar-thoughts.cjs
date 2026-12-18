const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
function load(file, dependencies = {}) {
    const exports = {};
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    new Function('exports', 'require', code)(exports, id => dependencies[id] || {});
    return exports;
}
const conversation = load('lib/call-conversation.ts', { 'pinyin-pro': { pinyin: () => [] } });
const speech = load('lib/speech-text.ts', { './spatial-route': { extractSpatialRoute: text => ({ text }) } });
const sentences = load('lib/call-speech.ts');
for (const marker of ['[挂断语音通话]', '【挂断视频通话】', '[HANGUP]', '[结束语音通话]']) {
    assert.equal(conversation.stripHangup('晚安。' + marker), '晚安。');
    assert.equal(speech.cleanCallDisplayText('晚安。' + marker), '晚安。');
    assert.equal(speech.stripActionsForSpeech('晚安。' + marker), '晚安。');
    assert.equal(conversation.closingTurn('挂断电话', false, false).finish('晚安。' + marker), true);
    assert.equal(conversation.closingTurn('先别挂，我拿杯水', false, true).finish('晚安。' + marker), false);
    assert.equal(conversation.closingTurn('你好', false, true).finish('晚安。' + marker), true);
}
assert.deepEqual(sentences.splitCallSpeech('“第一句。第二句！第三句。”'), ['“第一句。', '第二句！', '第三句。”']);
assert.deepEqual(sentences.splitCallSpeech("I'm here. Don't worry!"), ["I'm here.", "Don't worry!"]);
const screen = fs.readFileSync('components/chat/voice-call-screen.tsx', 'utf8');
assert.match(screen, /aria-label="查看角色心声"/);
assert.match(screen, /role="dialog" aria-modal="true" aria-label="角色心声"/);
assert.match(screen, /setThoughts\(prev =>/);
assert.doesNotMatch(screen, /showSubtitle\(hasNarration \? displayText/);
assert.match(screen, /streamAudio: false/);
const spatial = fs.readFileSync('lib/binaural-rt.ts', 'utf8');
assert.match(spatial, /createPanner\(\)/);
assert.match(spatial, /panningModel = "HRTF"/);
assert.match(spatial, /panner\.positionZ/);
assert.doesNotMatch(spatial, /createStereoPanner\(\)/);
console.log('PASS private avatar thoughts, incremental narration captions, quoted speech, contractions, Chinese hangup controls and preserved front/back HRTF');

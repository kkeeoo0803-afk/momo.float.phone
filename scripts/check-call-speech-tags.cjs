// Offline tests for speech-tag attachment. No API calls.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../lib/call-speech.ts'), 'utf8');
const api = {};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports: api });
const split = text => Array.from(api.splitCallSpeech(text));
(async () => {
  for (const tag of ['chuckle', 'laughs', 'sighs', 'breath', 'inhale', 'exhale', 'gasps', 'coughs', 'humming']) {
    assert.deepEqual(split(`(${tag})\n你好。`), [`(${tag}) 你好。`]);
    assert.deepEqual(split(`你好。\n(${tag})`), [`你好。 (${tag})`]);
    assert.deepEqual(split(`(${tag})`), []);
    assert.deepEqual(split(`你好。\n(${tag})\n再见。`), ['你好。', `(${tag}) 再见。`]);
    const delivered = [];
    const publisher = api.createCallSentencePublisher(text => delivered.push(text));
    await publisher.push(`(${tag.slice(0, 2)}`);
    assert.equal(delivered.length, 0);
    await publisher.push(`${tag.slice(2)})\n`);
    assert.equal(delivered.length, 0);
    await publisher.push('你好。\n');
    assert.equal(delivered.length, 1);
    assert.deepEqual(split(delivered[0]), [`(${tag}) 你好。`]);
    assert.equal(publisher.published, `(${tag})\n你好。\n`);
    await publisher.push('再见。\n');
    assert.equal(delivered.length, 2);
  }
  assert.deepEqual(split('(sighs)\n(breath)\n你好。'), ['(sighs) (breath) 你好。']);
  assert.deepEqual(split('(laughs)你好。再见。'), ['(laughs)你好。', '再见。']);
  assert.deepEqual(split('你好。再见。'), ['你好。', '再见。']);
  for (const screen of ['voice', 'video']) {
    const text = fs.readFileSync(path.join(__dirname, `../components/chat/${screen}-call-screen.tsx`), 'utf8');
    const replay = text.slice(text.indexOf('const handleReplaySubtitle'));
    assert.match(replay, /stripActionsForSpeech\(stripBilingualForSpeech\(cleanCallControls\(spokenText\)\), true\)/);
  }
  console.log('PASS speech tags: standalone attachment, trailing tags, tag-only suppression, chunked streaming, multiple tags, replay preservation');
})().catch(error => { console.error(error); process.exitCode = 1; });

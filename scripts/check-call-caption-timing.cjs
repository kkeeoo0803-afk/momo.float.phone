const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const api = {};
const source = fs.readFileSync('lib/call-speech.ts','utf8');
new Function('exports', ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(api);
(async () => {
  const lines = ['One!', 'One!', 'Three!'];
  const displayed = [];
  const current = () => true;
  const pending = api.revealCallLines(lines.join(' '), line => displayed.push(line), current);
  assert.deepEqual(displayed, lines.slice(0,1));
  await pending;
  assert.deepEqual(displayed, lines);
  const started = [];
  await assert.rejects(api.playCallSpeechUnits({units:lines,signal:new AbortController().signal,synthesize:async line=>line==='Three!'?null:line,play:()=>({promise:Promise.resolve(),abort(){}}),onStart:line=>started.push(line)}));
  await api.revealCallLines(lines.join(' '), line=>started.push(line),current,started.length);
  assert.deepEqual(started,lines);
  let active = true;
  const interrupted = [];
  const task = api.revealCallLines(lines.join(' '), line=>interrupted.push(line),()=>active);
  active=false;
  await task;
  assert.deepEqual(interrupted,['One!']);
  for(const kind of ['group','video','voice']) {
    const screen = fs.readFileSync(`components/chat/${kind}-call-screen.tsx`,'utf8');
    assert.match(screen,/captionId: latestLine\?\.id/);
    assert.match(screen,/captionId=\{latestLine\?\.id\}/);
    assert.doesNotMatch(screen,/CallHistoryPopover/);
  }
  console.log('PASS repeated captions, delayed display, interrupted fallback, failed clip resume, screen bindings');
})().catch(error=>{console.error(error);process.exitCode=1});

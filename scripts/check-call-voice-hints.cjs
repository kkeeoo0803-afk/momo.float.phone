const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const source = fs.readFileSync('lib/stt-cloud.ts', 'utf8');
const js = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const api = {};
let sample;
const deps = {
  './settings-storage':{loadBindingConfig:()=>({}),resolveBinding:()=>({})},
  '@/lib/stt-corrections':{correctRecognition:text=>text},
  './stt-remote':{transcribeVoiceDetail:async()=>sample},
  './hold-recording':{}
};
new Function('exports','require',js)(api,id=>deps[id]);
(async()=>{
  const ctrl = new AbortController();
  const blob = new Blob(['test']);
  const read = () => api.transcribeBoundRecordingDetail(blob,ctrl.signal);
  for (const [emotion, expected] of [['SAD','难过'],['ANGRY','生气'],['HAPPY','开心'],['NEUTRAL',''],['unknown','']]) {
    sample={text:'我没事',emotion};
    const result = await read();
    assert.equal(result.text,sample.text);
    if(expected) assert.ok(result.voiceHint.includes(expected)); else assert.equal(result.voiceHint,'');
    assert.ok(!result.voiceHint.includes(sample.text));
  }
  for(const [event, expected] of [['Laughter','笑声'],['Crying','哭声'],['Sigh','叹气声']]) {
    sample={text:'。',event};
    const result=await read();
    assert.equal(result.text,''); assert.ok(result.voiceHint.includes(expected));
    await assert.rejects(api.transcribeBoundRecording(blob,ctrl.signal),/未识别到文字/);
  }
  sample={text:'',sounds:[{name:'Giggle',prob:.6}]};
  assert.match((await read()).voiceHint,/笑声/);
  sample={text:'',emotion:'SAD',event:'Breath'};
  await assert.rejects(read(),/未识别到文字/);
  sample={text:'下一句',emotion:'NEUTRAL'};
  const pending=read();ctrl.abort();await assert.rejects(pending,/取消/);
  console.log('PASS call voice hints, neutral, event-only, silence, text-only compatibility and cancellation');
})().catch(e=>{console.error(e);process.exitCode=1});
// Run with node scripts/check-hold-recording.cjs. Synthetic data only, no microphone or network access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
let now = 0, uploads = 0, transcript = '', cleanup, fetchSignal, endpoint;
const window = new EventTarget(), document = new EventTarget();
window.top = window;
const navigator = { mediaDevices: {} };
const wait = () => new Promise(resolve => setImmediate(resolve));
let respond;
const env = { window, document, navigator, performance: { now: () => now }, fetch(url, {signal}) {
    uploads++; endpoint = url; fetchSignal = signal;
    return new Promise(resolve => { respond = () => resolve(new Response(' hello ')); });
} };
function load(file, deps = {}) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const js = ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022}}).outputText;
    const exports = {};
    new Function('exports', 'require', ...Object.keys(env), js)(exports, name => deps[name], ...Object.values(env));
    return exports;
}
const commands = [];
const native = window.FloatHoldMic = { postMessage(data) { commands.push(JSON.parse(data)); } };
let tracks = 0, requests = 0, resolveStream;
const stream = { getTracks: () => [{stop: () => tracks++}] };
navigator.mediaDevices.getUserMedia = () => { requests++; return new Promise(resolve => { resolveStream = resolve; }); };
env.MediaRecorder = class {
    state = 'inactive';
    start() { if (this.constructor.broken) throw new Error('start'); this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable?.({data: new Blob(['test'])}); this.onstop?.(); }
};
const capture = load('lib/hold-recording.ts');
const slot = {sttConfigId:'chosen'};
const settings = {loadBindingConfig: () => ({}), resolveBinding:()=>slot, loadVoiceConfigs:()=>['unused','chosen'].map(id=>({id,provider:'OpenAI',apiKey:'fake',baseUrl:`https://${id}.invalid`}))};
const stt = load('lib/stt-cloud.ts', {'./settings-storage':settings,'./hold-recording':capture,'@/lib/stt-corrections':{correctRecognition:text=>text},'./stt-remote':{transcribeVoiceDetail:async()=>{throw new Error('Unexpected VPS request in explicit binding test');}}});
const react = { useCallback: fn=>fn, useRef: current=>({current}), useState: init=>[init,()=>{}], useEffect: fn=>{ cleanup = fn(); } };
const {useHoldToTalk} = load('components/chat/use-hold-to-talk.ts', {react,'@/lib/hold-recording':capture,'@/lib/stt-cloud':stt});
const press = useHoldToTalk({canStart:()=>true,onTranscript:text=>{transcript=text;}});
const h = press.pressHandlers;
const event = {button:0,isPrimary:true,pointerId:1,preventDefault(){},currentTarget:{setPointerCapture(){}}};
const down = () => h.onPointerDown(event);
const up = () => {now += 700; h.onPointerUp(event); h.onLostPointerCapture(event);};
function reply(payload) {native.onmessage({ data: JSON.stringify({id:commands.at(-1).id,...payload}) });}
(async()=>{
    down(); down(); assert.equal(commands.length,1); up(); await wait();
    assert.equal(commands.at(-1).op,'cancel'); assert.equal(uploads,0);
    down(); reply({ready:true}); await wait(); h.onPointerCancel(event); up();
    assert.equal(commands.at(-1).op,'cancel'); assert.equal(uploads,0);
    down(); reply({ready:true}); await wait(); h.onPointerUp({...event,pointerId:2}); assert.equal(commands.at(-1).op,'start');
    up(); assert.equal(commands.at(-1).op,'stop'); reply({audio:'YWJj'}); await wait();
    assert.equal(requests,0); assert.equal(uploads,1); assert.equal(endpoint,'https://chosen.invalid/audio/transcriptions');
    press.cancel(); assert.equal(fetchSignal.aborted,true); respond(); await wait(); assert.equal(transcript,'');
    down(); reply({ready:true}); await wait(); up(); reply({audio:'YWJj'}); await wait(); respond(); await wait();
    assert.equal(transcript,'hello'); assert.equal(uploads,2);
    down(); reply({error:'denied'}); await wait(); assert.equal(requests,0);
    down(); reply({ready:true}); await wait(); cleanup(); assert.equal(commands.at(-1).op,'cancel');
    delete window.FloatHoldMic;
    down(); up(); resolveStream(stream); await wait(); assert.equal(tracks,1); assert.equal(uploads,2);
    down(); cleanup(); resolveStream(stream); await wait(); assert.equal(tracks,2); assert.equal(uploads,2);
    const args = {signal:new AbortController().signal,onFailure:assert.fail};
    env.MediaRecorder.broken=true;
    const broken = capture.startCallRecording(args); resolveStream(stream); await assert.rejects(broken,/启动失败/); assert.equal(tracks,3);
    env.MediaRecorder.broken=false;
    let attempts=0;
    navigator.mediaDevices.getUserMedia=async ({audio})=>{ if (++attempts===1) throw new DOMException('test','NotReadableError'); assert.equal(audio.echoCancellation,false); return stream; };
    const rec = await capture.startCallRecording(args); assert.equal(attempts,2); assert.equal((await rec.stop()).size,4); assert.equal(tracks,4);
    slot.sttConfigId='missing'; await assert.rejects(stt.transcribeBoundRecording(new Blob(['test']),args.signal),/绑定/); assert.equal(uploads,2);
    console.log('PASS native-only capture, fast release, double press, pointer loss, cancel, abort, stale results, unmount, track cleanup, NotReadableError fallback and bound STT only');
})().catch(error=>{console.error(error); process.exitCode=1;});

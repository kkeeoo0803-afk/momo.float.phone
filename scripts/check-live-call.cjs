// Local synthetic frames and stub network only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const vm = require('node:vm');
const path = require('node:path');
const tick = () => new Promise(resolve => setImmediate(resolve));
const load = (name, deps = {}, env = {}) => {
    const out = {};
    const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../lib', name + '.ts'),'utf8'), {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
    vm.runInNewContext(code,{exports:out,require:key=>deps[key] || {},console,Blob,DOMException,AbortController,Response,TextDecoder,setTimeout,clearTimeout,...env});
    return out;
};
(async () => {
    let stopped=0, disconnected=0, processor;
    const track = {stop(){stopped++;}};
    const listener = load('call-listener',{}, { navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[track]})}}, AudioContext:class {
        sampleRate=16000;
        createMediaStreamSource(){return {connect(){},disconnect(){disconnected++;}};}
        createScriptProcessor(){return processor={connect(){},disconnect(){disconnected++;}};}
        async resume(){} async close(){}
    }});
    const mic = new AbortController();
    let starts=0,ready=0;
    const turn = listener.listenForUtterance(mic.signal,()=>ready++,()=>starts++);
    await tick();
    function feed(level,n){for(let i=0;i<n;i++)processor.onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array(800).fill(level)},outputBuffer:{getChannelData:()=>new Float32Array(800)}});}
    feed(0,500);feed(.4,1);feed(0,30);assert.equal(starts,0);
    feed(.08,8);feed(0,12);feed(.08,8);feed(0,39);
    assert.equal(starts,1);assert.equal(stopped,0);feed(0,1);
    const audio = await turn;
    assert.equal(ready,1);assert.equal(stopped,1);assert.equal(disconnected,2);
    assert.equal(audio.type,'audio/wav');assert.ok(audio.size<80000);
    const abortMic=listener.listenForUtterance(mic.signal,()=>{},()=>{});
    mic.abort();await assert.rejects(abortMic,{name:'AbortError'});assert.equal(stopped,2);
    const pcm=load('call-pcm',{'./call-listener':listener});
    const speech=load('speech-text',{'./spatial-route':load('spatial-route')});
    const test='(chuckle) 听得清清楚楚，(breath) 小狗耳朵一直给你留着呢。';
    assert.equal(speech.stripActionsForSpeech('（伸手扶眼镜）'+test,true),test);
    assert.doesNotMatch(speech.stripActionsForSpeech(test), /breath|chuckle/);
    let stream, calls=[], scheduled=[], ended=0;
    class AudioContext {
        state='running';currentTime=1;
        createGain(){return {gain:{},connect(){},disconnect(){}};}
        createBuffer(c,len,rate){return {duration:len/rate,getChannelData:()=>new Float32Array(len)};}
        createBufferSource(){return {connect(){},disconnect(){},start(t){scheduled.push({t,node:this});},stop(){ended++;}};}
    }
    const tts=load('tts-service',{'./speech-text':speech,'./call-pcm':pcm,'./call-speech':load('call-speech')},{window:{AudioContext,addEventListener(){}},fetch:async(url,init)=>{
        const body=JSON.parse(init.body);calls.push(body);
        if(!body.stream)return new Response(JSON.stringify({data:{audio:'0102'}}));
        return new Response(new ReadableStream({start(c){stream=c;}}),{headers:{'content-type':'text/event-stream'}});
    }});
    const config={provider:'Minimax',model:'speech-2.8-hd',apiKey:'fake',defaultVoice:'test'};
    await tts.synthesizeSpeech(test,config);assert.equal(calls[0].text,test);
    await tts.synthesizeSpeech(test,{...config,model:'speech-02-hd'});assert.doesNotMatch(calls[1].text,/breath|chuckle/);
    const play=()=>tts.playCallSpeech(test, config,()=>{throw Error('unexpected fallback');},{streamAudio:true});
    const task=play();await tick();assert.equal(calls[2].text,test);assert.equal(calls[2].audio_setting.format,'pcm');
    const send=str=>stream.enqueue(new TextEncoder().encode(str));
    send('data: {"data":{"audio":"004');send('000c0","status":1}}\r\n\r\n');await tick();
    assert.equal(scheduled.length,1,'first chunk scheduled before final response');
    send('data: {"data":{"audio":"0000","status":1}}\n\ndata: {"data":{"audio":"004000c00000","status":2}}\n\n');
    await tick();assert.equal(scheduled.length,2);assert.ok(scheduled[1].t>scheduled[0].t);
    for(const item of scheduled)item.node.onended();
    const [wav]=await task.promise;assert.equal(wav.size,50);assert.equal(wav.type,'audio/wav');
    const next=play();await tick();send('data: {"data":{"audio":"0010","status":1}}\n\n');await tick();next.abort();
    await assert.rejects(next.promise,{name:'AbortError'});assert.equal(ended,1);
    const screen=fs.readFileSync(path.join(__dirname,'../components/chat/voice-call-screen.tsx'),'utf8');
    const effectSource=screen.slice(screen.indexOf('        if (!autoMic || !readyForVoice'),screen.indexOf('    }, [autoMic, readyForVoice'));
    let startCallback, resolveClip, resolveText, sent=[], micState='';
    let timers=[];
    const capture={current:null}, state={current:'IDLE'};
    const utterance=(_signal,_ready,start)=>{startCallback=start;return new Promise(resolve=>resolveClip=resolve);};
    const recognize=()=>new Promise(resolve=>resolveText=resolve);
    const env={prefsRef:{current:{pauseMs:2000}},autoMic:true,readyForVoice:true,listenTurn:true,micError:'',captureRef:capture,stateRef:state,document:{hidden:false},languagesRef:{current:{input:'zh'}},session:{contactId:'fake'},runTurnRef:{current:text=>sent.push(text)},setCallState:value=>state.current=value,setMicStatus:value=>micState=value,setMicError:()=>{},listenForUtterance:utterance,transcribeBoundRecordingDetail:recognize,AbortController,setTimeout:fn=>{timers.push(fn);return 0;},clearTimeout:()=>{}};
    const runEffect=()=>Function(...Object.keys(env), effectSource)(...Object.values(env));
    let cleanup=runEffect();void timers.shift()();startCallback();resolveClip(new Blob(['test']));await tick();resolveText({text:' hello ',voiceHint:'开心'});await tick();
    assert.deepEqual(sent,['hello'],'recognized speech submits without confirmation');cleanup();
    env.readyForVoice=false;assert.equal(runEffect(),undefined,'mute/text/replay do not listen');env.readyForVoice=true;
    for(const cancel of [()=>{cleanup();},()=>{env.document.hidden=true;},()=>{state.current='ENDED';}]) {
        env.document.hidden=false;state.current='IDLE';timers=[];
        cleanup=runEffect();void timers.shift()();startCallback();resolveClip(new Blob(['test']));await tick();cancel();resolveText({text:'late',voiceHint:''});await tick();cleanup();
        assert.deepEqual(sent,['hello'],'late recognition must not send');
    }
    const engine=fs.readFileSync(path.join(__dirname,'../lib/chat-engine.ts'),'utf8');
    const stripper=engine.slice(engine.indexOf('function createStreamingTimestampStripper'),engine.indexOf('\nfunction emptyResponseDetails'));
    const strip=load('api-helpers').stripHallucinatedTimestamps;
    const createStripper=Function('stripHallucinatedTimestamps',ts.transpileModule(stripper,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText+'; return createStreamingTimestampStripper;')(strip);
    const incremental=createStripper(true);assert.equal(incremental.push('你好。'),'你好。');assert.equal(incremental.push('(2026-12-14 16:00'),'');assert.equal(incremental.push(') 晚安。'),'晚安。');assert.equal(incremental.flush(),'');
    console.log('PASS hands-free automatic send, pause, silence, late-result cancellation, tags, low-latency text, first PCM before final, replay WAV, no duplicate and hangup');
})().catch(e=>{console.error(e);process.exitCode=1;});

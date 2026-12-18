// Fake timers and audio contexts exercise stalled browser APIs without live services.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict'),ts=require('typescript');
const code=ts.transpileModule(fs.readFileSync('lib/tts-service.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
function setup({decodeHang=false,morphHang=false}={}){
 const timers=new Map();let seq=0,clock=0,started=0,disposed=0;
 const buffer={duration:1,length:48000,sampleRate:48000,numberOfChannels:1,getChannelData:()=>new Float32Array(48000)};
 const gain=()=>({gain:{value:1,setValueAtTime(){},linearRampToValueAtTime(){},cancelScheduledValues(){}},connect(){},disconnect(){}});
 const ctx={state:'running',sampleRate:48000,get currentTime(){return clock},destination:{},createGain:gain,createBufferSource:()=>({connect(){},disconnect(){},start(){started++},stop(){}}),decodeAudioData:()=>decodeHang?new Promise(()=>{}):Promise.resolve(buffer),suspend:()=>Promise.resolve()};
 let finishMorph;const morph={input:gain(),output:gain(),schedule(){},dispose(){disposed++}};
 const exports={};vm.runInNewContext(code,{exports,require:id=>id==='./binaural-rt'?{planCallRoute:()=>[],createMorphChain:()=>morphHang?new Promise(r=>finishMorph=r):Promise.resolve(morph)}:{},OfflineAudioContext:function(){return {...ctx,startRendering:async()=>buffer}},window:{AudioContext:function(){return ctx},localStorage:{getItem:()=>null},addEventListener(){}},Blob,DOMException,AbortController,console,URL:{createObjectURL:()=>'',revokeObjectURL(){}},setTimeout:(fn,ms)=>{const id=++seq;timers.set(id,{fn,ms});return id},clearTimeout:id=>timers.delete(id),setInterval:(fn,ms)=>{const id=++seq;timers.set(id,{fn,ms,interval:true});return id},clearInterval:id=>timers.delete(id)});
 const fire=ms=>{for(const [id,t]of [...timers])if(t.ms===ms){if(!t.interval)timers.delete(id);t.fn()}};
 return {api:exports,fire,timers,setClock:v=>clock=v,started:()=>started,lateMorph:()=>finishMorph(morph),disposed:()=>disposed};
}
const flush=async()=>{for(let i=0;i<15;i++)await Promise.resolve()};
(async()=>{
 let s=setup({decodeHang:true});let play=s.api.playAudioBlob(new Blob(['audio']));await flush();play.abort();await play.promise;s.fire(15000);await flush();assert.equal(s.started(),0);
 s=setup({decodeHang:true});const archive=s.api.combineCallAudio([new Blob(['one']),new Blob(['two'])]);await flush();s.fire(15000);assert.equal(await archive,null);
 s=setup();play=s.api.playAudioBlob(new Blob(['audio']));await flush();assert.equal(s.started(),1);s.setClock(2);s.fire(1000);await play.promise;assert.equal(s.timers.size,0);
 s=setup({morphHang:true});play=s.api.playAudioBlob(new Blob(['audio']),{binaural:true});await flush();s.fire(5000);await flush();assert.equal(s.started(),1);s.lateMorph();await flush();assert.equal(s.disposed(),1);play.abort();await play.promise;
 console.log('PASS decode cancellation, archive timeout, missing ended event, stalled HRTF and late HRTF cleanup');
})().catch(error=>{console.error(error);process.exitCode=1});

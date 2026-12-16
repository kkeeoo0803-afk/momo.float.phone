// Tests with fake audio and fake provider responses. Never calls a live API.
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
const ts=require('typescript');const assert=require('node:assert/strict');
function load(file, extra={}, stubs={}) {
 const exports={};
 const code=ts.transpileModule(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 vm.runInNewContext(code,{exports,require:name=>{if(stubs[name])return stubs[name];if(name==='./call-speech')return load('lib/call-speech.ts');return {};},console,Blob,Response,FormData,DOMException,AbortController,setTimeout,clearTimeout,...extra});
 return exports;
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
(async()=>{
 let requests=[];
 const tts=load('lib/tts-service.ts',{fetch:async(url,init)=>{requests.push({url,init});return new Response(JSON.stringify({data:{audio:'01020304'}}),{headers:{'content-type':'application/json'}});}}, {'./speech-text':{stripActionsForSpeech:t=>t}});
 const config={provider:'Minimax',apiKey:'fake-test-key',defaultVoice:'fake',enableTTS:true,enableSTT:false};
 const controller=new AbortController();
 const blob=await tts.synthesizeSpeech('hello',config,{signal:controller.signal});
 assert.equal(blob.size,4);assert.equal(JSON.parse(requests[0].init.body).audio_setting.sample_rate,44100);
 assert.equal(JSON.parse(requests[0].init.body).stream,false);
 controller.abort();assert.equal(requests[0].init.signal.aborted,false); // listener removed after body consumed
 let bodyCanceled=false;
 const aborting=load('lib/tts-service.ts',{fetch:async(url,init)=>({status:200,statusText:'OK',headers:{},arrayBuffer:()=>new Promise((resolve,reject)=>{init.signal.addEventListener('abort',()=>{bodyCanceled=true;reject(new DOMException('aborted','AbortError'));});})})},{'./speech-text':{stripActionsForSpeech:t=>t}});
 const c=new AbortController();const pending=aborting.synthesizeSpeech('hello',config,{signal:c.signal});
 await tick();c.abort();await assert.rejects(pending,{name:'AbortError'});assert.equal(bodyCanceled,true);
 const played=[];requests=[];
 const playback=tts.playCallSpeech('一。二。三。',config,clip=>{played.push(clip);return {promise:Promise.resolve(),abort(){}};});
 assert.equal((await playback.promise).length,3);assert.equal(requests.length,3);assert.equal(played.length,3);
 requests=[];const whole=tts.playCallSpeech('一。二。',config,()=>({promise:Promise.resolve(),abort(){}}),{preserveWhole:true});
 await whole.promise;assert.equal(requests.length,1);
 let resolvePlay;let stopped=0;let count=0;
 const replay=tts.playCallAudioClips([blob,blob],()=>{count++;return {promise:new Promise(resolve=>{resolvePlay=resolve;}),abort(){stopped++;resolvePlay();}};});
 replay.abort();await replay.promise;assert.equal(count,1);assert.equal(stopped,1);
 let form;
 const stt=load('lib/stt-cloud.ts',{fetch:async(url,init)=>{form=init.body;return new Response(JSON.stringify({text:'hello'}),{headers:{'content-type':'application/json'}});}});
 assert.equal(await stt.transcribeAudioBlob(new Blob(['fake'],{type:'audio/wav'}),{baseUrl:'https://example.invalid',apiKey:'fake',model:'fake'},undefined,'en'),'hello');
 assert.equal(form.get('language'),'en');
 const notes=load('lib/call-languages.ts');
 assert.equal(notes.callLanguageNote('default'),undefined);
 assert.match(notes.callLanguageNote('en'),/英文台词 \| 中文释义/);
 requests=[];
 const starts=[], indices=[];
 await tts.playCallSpeech('好。'.repeat(30),config,(_,i,total)=>{
   indices.push(i);assert.equal(total,30);return {promise:Promise.resolve(),abort(){}};
 },{onStart:t=>starts.push(t)}).promise;
 assert.equal(requests.length,30);
 assert.deepEqual(starts,Array(30).fill('好。'));
 assert.deepEqual(indices,Array.from({length:30},(_,i)=>i));
 const {routeSection}=load('lib/call-speech.ts');
 assert.deepEqual(routeSection([0,1,2],0,2),[0,1]);
 assert.deepEqual(routeSection([0,1,2],1,2),[1,2]);
 const store={'./kv-db':{registerKvMigration(){}}};
 const {correctRecognition,correctionError}=load('lib/stt-corrections.ts',{},store);
 const rule=(find,replacement,regex=false,enabled=true)=>({find,replacement,regex,enabled});
 assert.equal(correctRecognition('小坊.小坊.',[rule('小坊.','阿念'),rule('(阿)(念)','$2$1',true),rule('念','错',false,false)]),'念阿念阿');
 assert.equal(correctRecognition('原文',[rule('原文','$1')]),'$1');
 assert.ok(correctionError(rule('[','',true)));
 assert.equal(correctRecognition('原文',[rule('[','',true)]),'原文');
 const {nextCallDelay,splitCallResponse}=load('lib/call-response.ts');
 assert.equal(nextCallDelay('好。[NEXT:7][内心][NEXT:1][/内心]'),7);
 for(const value of ['[NEXT:WAIT]','[NEXT:abc]',''])assert.equal(nextCallDelay(value),0);
 assert.equal(splitCallResponse('好。[NEXT:7]').text,'好。');
 assert.equal(splitCallResponse('好。[内心]想念[NEXT:1][/内心]').thought,'想念');
 const {callDeadline}=load('lib/call-auto-chat.ts',{},store);
 const cfg={enabled:true,minSeconds:5,maxSeconds:60};
 assert.equal(callDeadline(cfg,100,1),60001);assert.equal(callDeadline(cfg,7,1),7001);assert.equal(callDeadline(cfg,0,1),0);
 const {cleanCallControls}=load('lib/speech-text.ts');
 assert.equal(cleanCallControls('（贴近）贴近生活<#0.5#>'),'贴近生活');
 assert.equal(cleanCallControls('等<#0.5#>',true),'等<#0.5#>');
 console.log('PASS MiniMax audio settings, external cancel during response body, sentence playback, whole-route fallback and cached replay cancellation');
})().catch(error=>{console.error(error);process.exitCode=1;});

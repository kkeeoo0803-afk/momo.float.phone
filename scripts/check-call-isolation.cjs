const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict'),ts=require('typescript');
let active=true,listener,cleared=0;const events=[];
const session={id:'session',contactId:'character'};
const stubs={
 './call-session-store':{isCallActiveForSession:()=>active,getActiveCall:()=>active?{sessionId:'session'}:null,subscribeActiveCall:fn=>{listener=fn;return()=>listener=null}},
 './chat-storage':{loadChatSessions:()=>[session],clearFollowUpSchedule:()=>cleared++},
 './bg-timer':{bgSetInterval:()=>()=>{}},
};
const fallback=new Proxy({}, {get:(_,key)=>key==='clearFollowUpSchedule'?()=>cleared++:()=>{}});
const api={};const code=ts.transpileModule(fs.readFileSync('lib/follow-up-service.ts','utf8')+'\nexport const testCallIsolation = { fireFollowUp, fireIdleReconnect, fireTimedWake, beginBackgroundApiRun, isBackgroundGenerationCancelled };',{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
vm.runInNewContext(code,{exports:api,require:id=>stubs[id]||fallback,console,AbortController,DOMException,setTimeout,clearTimeout,window:{addEventListener(){},removeEventListener(){},dispatchEvent:e=>events.push(e)},document:{addEventListener(){},removeEventListener(){}}});
(async()=>{
 assert.equal((await api.requestBackgroundChatReply('session')).skipped,'call_active');
 const t=api.testCallIsolation;
 await t.fireFollowUp({sessionId:'session',count:0});await t.fireIdleReconnect({sessionId:'session'});await t.fireTimedWake({sessionId:'session'});
 assert.equal(cleared,0);assert.equal(events.length,0);
 const result=await api.parseAndSaveResponse('must not save','session',0,undefined,[]);assert.equal(result.hasVisible,false);
 const controller=t.beginBackgroundApiRun('session');api.startFollowUpService();assert.equal(controller.signal.aborted,true);
 active=false;assert.equal(t.isBackgroundGenerationCancelled('session'),true); // In-flight cancellation survives hangup.
 api.stopFollowUpService();assert.equal(listener,null);
 console.log('PASS call gates for background reply, follow-up, idle reconnect, timed wake, persistence and in-flight abort surviving hangup');
})().catch(error=>{console.error(error);process.exitCode=1});

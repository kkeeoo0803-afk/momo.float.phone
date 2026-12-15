// Offline regression tests. No credentials or paid requests.
const fs=require('node:fs'),ts=require('typescript'),assert=require('node:assert/strict');
function load(name,stubs={}) {const exports={};Function('require','exports','DOMException',ts.transpileModule(fs.readFileSync(require.resolve('../lib/'+name+'.ts'),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText)(n=>stubs[n]||require(n),exports,DOMException);return exports;}
const speech=load('call-speech');
const {createGroupCallPublisher}=load('call-group-stream',{'./call-speech':speech});
function parse(text) {const rows=[];for(const line of text.split('\n')) {const m=line.match(/^\[(P[12])\]:\s*(.*)$/);if(m)rows.push({characterId:m[1],characterName:m[1],responseText:m[2]});else if(rows.length)rows.at(-1).responseText+='\n'+line;}return rows.map(r=>({...r,responseText:r.responseText.trim()}));}
(async()=>{
 const shown=[];const publisher=createGroupCallPublisher(parse,(r,i)=>shown.push([i,r.characterId,r.responseText]));
 await publisher.push('[P1]: 你好。下一');assert.equal(shown.length,1);assert.equal(shown[0][2],'你好。');
 await publisher.push('句！\n[P2]: 早安。还');assert.deepEqual(shown.map(r=>r[1]),['P1','P1','P2']);
 assert.equal(shown[2][2],'早安。');assert.ok(!shown.some(r=>r[2].includes('还')));
 await publisher.push('好吗？明天');assert.equal(shown.at(-1)[2],'还好吗？');
 const held=[];const safe=createGroupCallPublisher(parse,r=>held.push(r));await safe.push('[P1]: 未闭合[状态]\n[P2]: 你好。下一句');assert.deepEqual(held,[]);
 const split=[];const partial=createGroupCallPublisher(parse,r=>split.push(r));for(const c of '[P1]: 好呀。再聊！\n[P2]: 收到。明白！')await partial.push(c);
 assert.deepEqual(split.map(r=>r.characterId),['P1','P1','P2']);
 for(const file of ['voice','group']) {const s=fs.readFileSync(require.resolve('../components/chat/'+file+'-call-screen.tsx'),'utf8');assert.ok(s.includes('useCallSubtitles'));assert.ok(s.includes('let paragraph = 0'));assert.ok(!s.includes('revealedText += '));assert.ok(!s.includes('scrollTop = subtitleScrollRef.current.scrollHeight'));}
 const css=fs.readFileSync(require.resolve('../styles/chat.css'),'utf8');assert.match(css,/touch-action: pan-y; overscroll-behavior-y: contain/);assert.ok(!css.includes('justify-content: flex-end; padding: 20px 24px'));
 const {correctTranscript}=load('call-conversation');
 assert.equal(correctTranscript('晨连军，你在吗？',[{id:'a',name:'陈怜君'}],['a']),'陈怜君，你在吗？');
 assert.equal(correctTranscript('晨连军，你在吗？',[{id:'a',name:'陈怜君'},{id:'b',name:'晨莲军'}],['a','b']),'晨连军，你在吗？');
 console.log('PASS incremental P1/P2, header chunks, no premature full text, held control tags, subtitle retention and scroll contract');
})().catch(e=>{console.error(e);process.exitCode=1;});

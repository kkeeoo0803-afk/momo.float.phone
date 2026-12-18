// Offline tests only. No microphone, credentials, or paid API requests.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const assert = require('node:assert/strict');
const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../lib/call-speech.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const exportsForTest = {};
vm.runInNewContext(code, { exports: exportsForTest, DOMException, setTimeout, clearTimeout });
const { splitCallSpeech, callReplyLines, playCallSpeechUnits } = exportsForTest;
function loadSpeechText() {
    const output = {};
    Function('require','exports',ts.transpileModule(fs.readFileSync(require.resolve('../lib/speech-text.ts'),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText)(name => name === './spatial-route' ? { extractSpatialRoute: text => ({ text }) } : require(name), output);
    return output;
}
const array = values => Array.from(values);
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
const tick = () => new Promise(resolve => setImmediate(resolve));
(async () => {
    assert.deepEqual(array(splitCallSpeech('「\n」')), []);
    assert.deepEqual(array(splitCallSpeech('「\n你好。\n」')), ['你好。']);
    assert.equal(exportsForTest.callSentencePause('让我想想……', 0), 1800);
    assert.equal(exportsForTest.callSentencePause('好。', 5), 2200);
    {
        const controller = new AbortController();
        const played = [], prepared = [];
        const task = playCallSpeechUnits({ units: ['a', 'b'], signal: controller.signal,
            synthesize: async text => { prepared.push(text); return text; },
            play: clip => { played.push(clip); return { promise: Promise.resolve(), abort() {} }; },
            pauseAfter: () => 10000,
        });
        await tick();
        assert.deepEqual(prepared, ['a', 'b'], 'prefetch continues during pause');
        assert.deepEqual(played, ['a']);
        controller.abort();
        await assert.rejects(task, { name: 'AbortError' });
        assert.deepEqual(played, ['a'], 'abort during pause must not start the next clip');
    }
    const story = "夜色渐深，小路旁的树影轻轻晃动，".repeat(30) + "他们终于回到了家。";
    const storyParts = array(splitCallSpeech(story));
    assert.ok(storyParts.length > 3);
    assert.equal(storyParts.join(""), story);
    assert.ok(storyParts.every(part => part.length <= 150));
    assert.deepEqual(array(splitCallSpeech('你好。再见！')), ['你好。', '再见！']);
    assert.deepEqual(array(splitCallSpeech('价格 3.14。Dr. Smith is here. Really? Yes!')), ['价格 3.14。', 'Dr. Smith is here.', 'Really?', 'Yes!']);
    assert.deepEqual(array(splitCallSpeech('你好（别在这里。断句）。下一句！')), ['你好（别在这里。断句）。', '下一句！']);
    assert.deepEqual(array(splitCallSpeech('“好呀！”然后呢？')), ['“好呀！”', '然后呢？']);
    assert.deepEqual(array(splitCallSpeech('「我去拿奶茶。」“好，等你。”')), ['「我去拿奶茶。」', '“好，等你。”']);
    assert.deepEqual(array(splitCallSpeech('(inhale) 你好。再见！')), ['(inhale) 你好。', '再见！']);
    assert.deepEqual(array(callReplyLines('“第一句。”第二句！')), ['“第一句。”', '第二句！']);
    assert.deepEqual(array(callReplyLines('你好[HANGUP]')), ['你好[HANGUP]']);
    const speechText = loadSpeechText();
    assert.equal(speechText.cleanCallDisplayText('贴近\n冷的话就把手缩好。<#0.5#>'), '冷的话就把手缩好。');
    assert.deepEqual(array(splitCallSpeech('')), []);
    {
        const controller = new AbortController();
        const playback = [deferred(), deferred(), deferred()];
        const requested = [], played = [], finished = [];
        const task = playCallSpeechUnits({ units: ['a','b','c'], signal: controller.signal,
            synthesize: async text => { requested.push(text); return text; },
            play: clip => { played.push(clip); return { promise: playback[played.length-1].promise, abort() {} }; },
            onPlayed: clip => finished.push(clip),
        });
        await tick();
        assert.deepEqual(requested, ['a','b']);
        assert.deepEqual(played, ['a']);
        assert.deepEqual(finished, []);
        playback[0].resolve(); await tick();
        assert.deepEqual(requested, ['a','b','c']);
        assert.deepEqual(played, ['a','b']);
        assert.deepEqual(finished, ['a']);
        playback[1].resolve(); await tick(); playback[2].resolve();
        assert.deepEqual(array(await task), ['a','b','c']);
    }
    {
        const controller = new AbortController(); controller.abort();
        let called = false;
        await assert.rejects(playCallSpeechUnits({units:['a'], signal:controller.signal,
            synthesize: async () => {called=true;return 'x';}, play() {throw Error('unexpected');}
        }), {name:'AbortError'});
        assert.equal(called,false);
    }
    {
        const controller = new AbortController(); const first = deferred(); let played = 0;
        const task = playCallSpeechUnits({units:['a','b'], signal:controller.signal,
            synthesize: () => first.promise,
            play() {played++;throw Error('unexpected');}
        });
        controller.abort(); first.resolve('late');
        await assert.rejects(task,{name:'AbortError'}); assert.equal(played,0);
    }
    {
        const controller = new AbortController(); const playing=deferred(); const requested=[]; let stops=0;
        const task=playCallSpeechUnits({units:['a','b','c'],signal:controller.signal,
            synthesize:async text=>{requested.push(text);return text;},
            play:()=>({promise:playing.promise,abort(){stops++;playing.resolve();}})
        });
        await tick(); controller.abort();
        await assert.rejects(task,{name:'AbortError'});
        assert.equal(stops,1);assert.deepEqual(requested,['a','b']);
    }
    {
        const controller=new AbortController();const playing=deferred();const played=[];
        const task=playCallSpeechUnits({units:['a','b','c'],signal:controller.signal,
            synthesize:async text=>{if(text==='b')throw Error('provider failed');return text;},
            play:clip=>{played.push(clip);return {promise:playing.promise,abort(){}};}
        });
        await tick(); playing.resolve();
        await assert.rejects(task,/provider failed/);assert.deepEqual(played,['a']);
    }
    {
        await assert.rejects(playCallSpeechUnits({units:['a'],signal:new AbortController().signal,
            synthesize:async()=>null,play(){throw Error('unexpected');}
        }),/没有返回音频/);
    }
    {
        const emitted = [];
        const publisher = exportsForTest.createCallSentencePublisher(text => emitted.push(text));
        for (const char of '你好。\n第二句！\n尚未完成') await publisher.push(char);
        assert.deepEqual(emitted, ['你好。\n', '第二句！\n']);
        assert.equal(publisher.published, '你好。\n第二句！\n');
        const inline = [];
        const early = exportsForTest.createCallSentencePublisher(text => inline.push(text));
        for (const char of '(chuckle)听得见。你还') await early.push(char);
        assert.deepEqual(inline, ['(chuckle)听得见。']);
        await early.push('在吗？我');
        assert.deepEqual(inline, ['(chuckle)听得见。','你还在吗？']);
        const safe = [];
        const bilingual = exportsForTest.createCallSentencePublisher(text => safe.push(text));
        for (const char of 'Hello! | 你好！\n下一句。\n') await bilingual.push(char);
        assert.deepEqual(safe, []);
        const tagged = exportsForTest.createCallSentencePublisher(text => safe.push(text));
        for (const char of '<think>别念。\n</think>正文。\n') await tagged.push(char);
        assert.deepEqual(safe, []);
        const pair = exportsForTest.createCallSentencePublisher(text => safe.push(text));
        await pair.push('EN: Hello.\nZH: 你好。\n');
        assert.deepEqual(safe, []);
        const directions = exportsForTest.createCallSentencePublisher(text => safe.push(text));
        await directions.push('（轻笑）你好。\n');
        assert.deepEqual(safe, []);
    }
    console.log('PASS sentence boundaries, decimal/abbreviation safety, bounded prefetch, real playback completion, early abort, late clips, hangup, synthesis failure and empty audio');
})().catch(error=>{console.error(error);process.exitCode=1;});

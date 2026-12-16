"use client";
import { SttCorrectionEditor } from '@/components/chat/stt-correction-editor';
import { useState } from 'react';
import { isBinauralEnabled, setBinauralEnabled } from '@/lib/binaural';
import { loadApiConfigs } from '@/lib/settings-storage';
import type { CallPreferences } from '@/lib/call-preferences';
import type { CallAutoChatConfig } from '@/lib/call-auto-chat';
export function CallSettingsPanel({value,onChange,auto,onAuto,close}: {value:CallPreferences;onChange:(v:CallPreferences)=>void;auto:CallAutoChatConfig;onAuto:(v:CallAutoChatConfig)=>void;close:()=>void}) {
    const [spatial,setSpatial] = useState(isBinauralEnabled);
    const patch = (v:Partial<CallPreferences>)=>onChange({...value,...v});
    const toggle = (label:string,key:'enhance'|'proactive'|'subtitles'|'streaming')=><label className="call-setting-row">{label}<input type="checkbox" role="switch" checked={value[key]} onChange={e=>patch({[key]:e.target.checked})}/></label>;
    return <div className="call-settings-backdrop"><section className="call-settings-panel" role="dialog" aria-label="通话设置" aria-modal="true">
        <header><h2>通话设置</h2><button onClick={close} aria-label="关闭通话设置">完成</button></header>
        <p>通话保持连接。语言、接口与模型从下一轮生效。</p>
        <label className="call-setting-row">自动搭话<input type="checkbox" role="switch" checked={auto.enabled} onChange={e=>onAuto({...auto,enabled:e.target.checked})}/></label>
        <label className="call-setting-row">由角色决定开口时间<input type="checkbox" role="switch" checked={!!auto.roleTiming} onChange={e=>onAuto({...auto,roleTiming:e.target.checked})}/></label>
        {auto.roleTiming ? <p>忽略间隔上下限。讲长故事时，角色可以分段续讲，每段会再次调用接口。关闭后可自定间隔范围。</p> : <>
        <label className="call-setting-row">间隔下限（秒）<input type="number" min="5" max="3600" value={auto.minSeconds} onChange={e=>onAuto({...auto,minSeconds:Number(e.target.value)})}/></label>
        <label className="call-setting-row">间隔上限（秒）<input type="number" min="5" max="3600" value={auto.maxSeconds} onChange={e=>onAuto({...auto,maxSeconds:Number(e.target.value)})}/></label>
        </>}
        <label className="call-setting-row">连续搭话轮次（0 为不限）<input type="number" min="0" max="999" value={auto.maxTurns} onChange={e=>onAuto({...auto,maxTurns:Number(e.target.value)})}/></label>
        <label className="call-setting-row">停顿后发送（秒）<input type="number" min="0.6" max="5" step="0.1" value={value.pauseMs/1000} onChange={e=>patch({pauseMs:Math.max(600,Math.min(5000,Number(e.target.value)*1000))})}/></label>
        <label className="call-setting-row">我的语言<select value={value.languages.input} onChange={e=>patch({languages:{...value.languages,input:e.target.value as 'zh'|'en'}})}><option value="zh">中文</option><option value="en">英文</option></select></label>
        <label className="call-setting-row">对方语言<select value={value.languages.output} onChange={e=>patch({languages:{...value.languages,output:e.target.value as 'default'|'zh'|'en'}})}><option value="default">跟随角色</option><option value="zh">中文</option><option value="en">英文与中文释义</option></select></label>
        <label className="call-setting-row">通话接口<select value={value.api} onChange={e=>patch({api:e.target.value})}><option value="character">跟随当前聊天绑定</option><option value="global">跟随全局</option>{loadApiConfigs().map(c=><option key={c.id} value={c.id}>{c.name || c.provider}</option>)}</select></label>
        <label className="call-setting-row">通话模型<input placeholder="留空跟随接口" value={value.model} onChange={e=>patch({model:e.target.value})}/></label>
        <label className="call-setting-row">双耳空间音频<input type="checkbox" role="switch" checked={spatial} onChange={e=>{setSpatial(e.target.checked);setBinauralEnabled(e.target.checked);}}/></label>
        {toggle('流式回复','streaming')}{toggle('姓名识别增强','enhance')}{toggle('允许角色主动结束','proactive')}{toggle('角色字幕','subtitles')}
        <SttCorrectionEditor/>
        <p>角色决定何时再开口，也可以保持安静。轮次耗尽只暂停搭话，你开口后重新计数。空间音频沿用当前双耳设置。</p>
    </section></div>;
}

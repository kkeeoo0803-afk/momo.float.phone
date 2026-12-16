"use client";
import { useState } from 'react';
import { correctionError, readCorrections, saveCorrections, type CorrectionRule } from '@/lib/stt-corrections';

export function SttCorrectionEditor() {
    const [rules, setRules] = useState(readCorrections);
    const [status, setStatus] = useState('');
    function update(next: CorrectionRule[]) {
        setRules(next);
        if (next.some(correctionError)) { setStatus('请补全规则，当前修改尚未保存'); return; }
        try { saveCorrections(next); setStatus('已保存'); } catch { setStatus('未能保存，请重试'); }
    }
    function move(index: number, to: number) {
        const next = [...rules];
        [next[index], next[to]] = [next[to], next[index]];
        update(next);
    }
    return <details style={{padding:'12px 0',fontSize:13}}>
        <summary style={{cursor:'pointer'}}>语音识别纠错词表 · {rules.length}</summary>
        <p>本机通用，按顺序自动替换识别结果。替换内容留空可删除匹配文字。高级正则无需斜杠，可用 $1、$2 引用捕获组。</p>
        {rules.map((rule, i) => {
            const patch = (value: Partial<CorrectionRule>) => update(rules.map((item, j) => i === j ? {...item, ...value} : item));
            return <div key={i} style={{display:'grid',gap:8,margin:'12px 0',padding:10,border:'1px solid #8886',borderRadius:12}}>
                <div style={{display:'flex',gap:12,flexWrap:'wrap'}}>
                    <label><input type="checkbox" checked={rule.enabled} onChange={e=>patch({enabled:e.target.checked})}/> 启用</label>
                    <label><input type="checkbox" checked={rule.regex} onChange={e=>patch({regex:e.target.checked})}/> 高级正则</label>
                </div>
                {(['find','replacement'] as const).map(field=><input key={field} aria-label={`${i+1} ${field==='find'?'识别原文':'替换为'}`} style={{width:'100%',minWidth:0,color:'inherit',background:'#8882',padding:8,borderRadius:8}} placeholder={field==='find'?'识别原文':'替换为'} value={rule[field]} maxLength={256} onChange={e=>patch({[field]:e.target.value})}/>)}
                {correctionError(rule) && <span role="alert">{correctionError(rule)}</span>}
                <div style={{display:'flex',gap:18}}>
                    <button type="button" disabled={!i} onClick={()=>move(i,i-1)}>上移</button>
                    <button type="button" disabled={i===rules.length-1} onClick={()=>move(i,i+1)}>下移</button>
                    <button type="button" onClick={()=>update(rules.filter((_,j)=>i!==j))}>删除</button>
                </div>
            </div>;
        })}
        <button type="button" style={{padding:'8px 12px',background:'#8883',borderRadius:10}} onClick={()=>update([...rules,{find:'',replacement:'',regex:false,enabled:true}])}>＋ 添加规则</button> <small role="status">{status}</small>
    </details>;
}

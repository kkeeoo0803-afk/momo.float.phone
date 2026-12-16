"use client";
import { useState } from 'react';
import { correctionError, readCorrectionTable, saveCorrectionTable, type CorrectionTable, type CorrectionRule } from '@/lib/stt-corrections';

const fieldStyle = { width: '100%', minWidth: 0, color: 'inherit', background: '#8882', padding: 8, borderRadius: 8 };

export function SttCorrectionEditor() {
    const [table, setTable] = useState(readCorrectionTable);
    const [status, setStatus] = useState('');
    const [newGroupName, setNewGroupName] = useState('');
    function update(next: CorrectionTable) {
        setTable(next);
        if (next.rules.some(correctionError) || next.groups.some(group => !group.name.trim())) {
            setStatus('请补全规则和分组名称，当前修改尚未保存');
            return;
        }
        try { saveCorrectionTable(next); setStatus('已保存'); } catch { setStatus('未能保存，请重试'); }
    }
    function patchRule(index: number, value: Partial<CorrectionRule>) {
        update({ ...table, rules: table.rules.map((rule, i) => i === index ? { ...rule, ...value } : rule) });
    }
    function move(index: number, to: number) {
        const rules = [...table.rules];
        [rules[index], rules[to]] = [rules[to], rules[index]];
        update({ ...table, rules });
    }
    function addGroup() {
        const name = newGroupName.trim();
        if (!name) { setStatus('请先填写新分组名称'); return; }
        update({ ...table, groups: [...table.groups, { id: crypto.randomUUID(), name, enabled: true }] });
        setNewGroupName('');
    }
    return <details style={{ padding: '12px 0', fontSize: 13 }}>
        <summary style={{ cursor: 'pointer' }}>语音识别纠错词表 · {table.groups.length} 组 · {table.rules.length} 条</summary>
        <p>本机通用。分组可折叠、改名和整组启停，规则可移动到其他分组。所有启用规则按原有顺序执行，分组只用于整理和启停，移动分组不改变替换顺序。规则前的序号表示执行顺序。</p>
        <p>替换内容留空可删除匹配文字。普通纠错可用英文斜线「/」分隔多种错字，例如「陈连庆/成联军」，下方填写统一替换后的正确名字，无需勾选高级正则。斜线两侧空格会被忽略。需要匹配文字中的斜线时，请开启高级正则。高级正则仍用「莲亮|连亮」匹配多种错字，可用 $1、$2 引用捕获组。</p>
        {table.groups.map(group => {
            const members = table.rules.map((rule, index) => ({ rule, index })).filter(({ rule }) => rule.groupId === group.id);
            return <details key={group.id} style={{ margin: '12px 0', padding: 10, border: '1px solid #8886', borderRadius: 12 }}>
                <summary style={{ cursor: 'pointer' }}>{group.name || '未命名分组'} · {members.length} 条{!group.enabled ? ' · 已停用' : ''}</summary>
                <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                    <label><input type="checkbox" checked={group.enabled} onChange={e => update({ ...table, groups: table.groups.map(item => item.id === group.id ? { ...item, enabled: e.target.checked } : item) })} /> 启用此分组</label>
                    <input aria-label="分组名称" style={fieldStyle} value={group.name} maxLength={40} onChange={e => update({ ...table, groups: table.groups.map(item => item.id === group.id ? { ...item, name: e.target.value } : item) })} />
                    {group.id !== 'default' && <button type="button" onClick={() => update({ groups: table.groups.filter(item => item.id !== group.id), rules: table.rules.map(rule => rule.groupId === group.id ? { ...rule, groupId: 'default' } : rule) })}>移除分组，将规则移至默认分组</button>}
                </div>
                {members.map(({ rule, index }, position) => <div key={index} style={{ display: 'grid', gap: 8, margin: '12px 0', padding: 10, border: '1px solid #8886', borderRadius: 12 }}>
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                        <span>#{index + 1}</span>
                        <label><input type="checkbox" checked={rule.enabled} onChange={e => patchRule(index, { enabled: e.target.checked })} /> 启用</label>
                        <label><input type="checkbox" checked={rule.regex} onChange={e => patchRule(index, { regex: e.target.checked })} /> 高级正则</label>
                    </div>
                    {(['find', 'replacement'] as const).map(field => <input key={field} aria-label={`${index + 1} ${field === 'find' ? '识别原文' : '替换为'}`} style={fieldStyle} placeholder={field === 'find' ? '识别原文' : '替换为'} value={rule[field]} maxLength={256} onChange={e => patchRule(index, { [field]: e.target.value })} />)}
                    {correctionError(rule) && <span role="alert">{correctionError(rule)}</span>}
                    <label>所属分组 <select aria-label={`规则 ${index + 1} 所属分组`} style={fieldStyle} value={rule.groupId} onChange={e => patchRule(index, { groupId: e.target.value })}>
                        {table.groups.map(item => <option key={item.id} value={item.id}>{item.name || '未命名分组'}</option>)}
                    </select></label>
                    <div style={{ display: 'flex', gap: 18 }}>
                        <button type="button" disabled={!position} onClick={() => move(index, members[position - 1].index)}>上移</button>
                        <button type="button" disabled={position === members.length - 1} onClick={() => move(index, members[position + 1].index)}>下移</button>
                        <button type="button" onClick={() => update({ ...table, rules: table.rules.filter((_, i) => i !== index) })}>删除</button>
                    </div>
                </div>)}
                <button type="button" style={{ padding: '8px 12px', background: '#8883', borderRadius: 10 }} onClick={() => update({ ...table, rules: [...table.rules, { find: '', replacement: '', regex: false, enabled: true, groupId: group.id }] })}>＋ 添加规则</button>
            </details>;
        })}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input aria-label="新分组名称" placeholder="新分组名称，如人名、常用词" style={{ ...fieldStyle, flex: '1 1 160px' }} value={newGroupName} maxLength={40} onChange={e => setNewGroupName(e.target.value)} />
            <button type="button" style={{ padding: '8px 12px', background: '#8883', borderRadius: 10 }} onClick={addGroup}>＋ 添加分组</button>
        </div>
        <small role="status">{status}</small>
    </details>;
}

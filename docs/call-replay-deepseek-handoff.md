# 通话回放交接

当前修改仅为源码实现。未运行类型检查、构建、打包、提交、推送或部署。

## 实现

- 手机桌面新增「通话回放」，包含通话列表、搜索、收藏筛选、角色字幕、单条播放及连续播放。
- 角色原始 TTS 音频沿用媒体库，不保存用户麦克风录音。
- 通话档案与音频索引独立保存，聊天编辑或删除不直接清除已归档音频。
- 整次收藏保护所属全部语音，单条收藏保护该音频及字幕和来源通话元数据。
- 未收藏音频按 30 天保留，取消旧 400 段上限。整次档案使用结束时间作为到期基准，未知结束时间使用开始时间。
- 单条收藏所在通话到期后，保留来源通话元数据和收藏条目，其余音频清理。
- 清理在 KV 与聊天数据水合后执行。启动约 5 秒后、每小时及页面重新可见时执行。网页关闭时无法执行，下一次打开补做。
- 媒体删除入口检查回放索引，避免普通媒体清理绕过保留规则。显式 force 删除依旧保留原语义。
- 旧记录通过已有 callAudioRef 回填归档，未保存或已清除的原音无法恢复。
- 聊天室取消折叠通话卡片，继续隐藏通话正文，底层消息与 AI 上下文不删除。
- 语音与视频共用字幕组件的重听按钮改为下方右对齐的无背景小三角。未修改左上角扬声器。

## 修改文件

新增 components/call-replay-app.tsx 和 components/call-replay-app.module.css。

修改 lib/call-audio-storage.ts、lib/call-session-store.ts、lib/media-cache-storage.ts、lib/desktop-config.ts、components/desktop-shell.tsx、components/icon-glyph.tsx、components/media-maintenance-scheduler.tsx、components/chat/call-subtitle-item.tsx、components/chat/chat-room.tsx，以及 voice-call-screen.tsx、video-call-screen.tsx、group-call-screen.tsx。

## 静态核对

使用 TypeScript createSourceFile 解析本次 13 个 TS/TSX 文件，未发现语法诊断。git diff --check 未报告空白错误，仅有仓库原有换行规范警告。此检查不包含类型检查及运行行为验证。

## DeepSeek 后续验证

用户要求由 DeepSeek 执行构建。请先按 package.json 确认项目命令。

```powershell
npx tsc --noEmit --incremental false
npm run build
```

项目存在 ignoreBuildErrors 配置，构建成功不能替代独立类型检查。

重点回归项目

1. 新旧桌面布局均出现新 App，文件夹及自定义 App 不受影响。
2. 同一角色连续两次语音、视频及群通话分成独立档案。
3. 新通话字幕与角色音频对应，尤其是分句 TTS、多语言、空句、重新生成及编辑后的归档语义。
4. 单条与连续播放、切换记录、返回桌面、播放失败、音频丢失，以及 URL 释放和停止行为。
5. 整次收藏及取消收藏，单条收藏到期后仅保留收藏内容与来源信息。
6. 到期清理、清理期间收藏、媒体删除入口、恢复备份后的引用，以及 IndexedDB 写入失败。kvSet 延用项目异步写入机制，界面保存提示不能证明落盘成功。
7. 聊天室不出现折叠卡片或泄漏通话正文，普通聊天、手动通话起止标记和 AI 记忆保留。
8. 语音与视频字幕长短句、多行、动描和双语的按钮对齐。群通话原界面没有使用共用 CallSubtitleItem 重听按钮，未额外增加通话内群字幕按钮，群音频可在新 App 中回放。
9. Android WebView 真机音频格式支持及连续播放的用户手势限制。此次没有真机验收。

## 保护要求

仓库有大量既存未跟踪文件，勿清理或 git add .。未修改 scripts/check-call-ui.cjs，未运行旧合并或批量重写脚本，未恢复 stash。未经新授权不要提交、推送、发布或打包 APK。

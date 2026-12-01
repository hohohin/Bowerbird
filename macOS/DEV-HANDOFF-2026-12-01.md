# 2026-12-01｜dev 跨端源码交接

GitHub 历史 `mac` 分支的末次推送为 `13fdfdb20d3c8d4ee176bda9177094c60591d745`，是本次 dev 源码 `56f550e3c113d349cfb99ecd9e820deca8383338` 的祖先。两端开发沿用 `dev`。本轮待推送范围是 `a0f08bda..56f550e3` 的六个源码提交及存档补记，历史 `mac` 无独立待推送内容。[Mac 收口记录](DEV-CONVERGENCE-2026-11-24.md)

## 自历史基线以来的更新

- 11 月 24 日至 26 日，合入跨端收口、扩展 0.5.3、探索采集、素材库导航与索引、画板卡片和联动、H3、分层候选及 MCP 管理。Windows 独立发布 2403、2502 至 2504、2601 和 2602。[阶段存档](../project_logs/2026-11-25-desktop-cloud-archive.md) · [画板合入](../project_logs/2026-11-25-canvas-dev-integration.md)
- 11 月 27 日至 30 日，加入本机常驻配音、H3 环境准备、画板对齐／撤销／剪贴板、快传、逐镜复刻、触发调度、无障碍与性能改进、草稿编辑器和原生交互修复。Windows 后续公开包为 2702、2901、2902、3001。Windows 3001 安装包带 VC++ x64 运行库。[发布流水](../dev-doc/DESKTOP-UPDATES.md) · [草稿阶段一](../project_logs/2026-11-30-draft-editor-phase1.md)
- 11 月 30 日至 12 月 1 日，收录画板工具栏、Agent 对话详情和 MCP 关联工作树，随后加入画板播放线、配乐、旁白、VoxCPM2 续聊及 Agent 的当轮检索与编辑授权。[11 月 30 日存档](../project_logs/2026-11-30-canvas-agent-mcp-archive.md) · [本轮范围与结果](../project_logs/2026-12-01-playline-voice-archive.md)

可从仓库根列出该区间完整提交及最终文件差异。

```sh
git log --reverse --oneline 13fdfdb2..56f550e3
git diff --stat 13fdfdb2..56f550e3
```

## 平台差异与验证

播放线及 SQLite 0066／0067 属于共用源码。最新六个源码提交没有修改 macOS 打包配置或桥接文件。Windows WebView2、SQLite 升级和合成媒体 FFmpeg 导出已复测。macOS 仍沿现有 DMG、签名与公证流程，WKWebView 剪辑预览、导出、音轨混音和 Intel 实机未复测。VoxCPM2 自动安装与 CUDA 推理专项当前面向 Windows x64。[macOS 验收](RELEASE-READINESS.md) · [角色声音](../dev-doc/VOICE-STUDIO.md)

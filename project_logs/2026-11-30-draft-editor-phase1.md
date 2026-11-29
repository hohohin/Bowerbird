# 2026-11-30 草稿编辑器阶段一存档

草稿编辑器阶段一与配套回归一并合入 `dev`，父提交为已合入的画板触发卡修复 `1011e6c2`。两项工作修改的文件路径不重叠，候选快进前后的 21 个草稿交付文件逐一核对了 SHA-256。

## 开发范围

- 阶段一增加图层旋转、翻转、非等比缩放、八种混合模式和栅格蒙版。草稿保留 `schemaVersion: 1`，旧存档继续可读，蒙版计入原生像素预算。
- 魔棒和羽化沿用选区区间、画笔瓦片和撤销历史。画笔新增铅笔、扁平笔尖、倾斜采样和 v2 偏好迁移。
- PSD 保留图层混合模式和可编辑文字。启用的蒙版烘焙进导出图层透明度，草稿工程继续保留可编辑蒙版。[功能与契约](../dev-doc/DRAFT-EDITOR.md)

## 验收记录

- 合入基线上复跑 `npm run test:draft`，27 项 Node 测试和全部 15 个 Chromium 脚本通过，包含画板草稿原位更新。图片标注、AI 分层视口及原有工程 PSD 导出回归通过。桌面生产构建含 TypeScript、Cloud 路由契约和 Vite，均通过。[草稿回归日志](../.tmp/draft-phase1-archive-2026-11-30/regression/draft.log) · [构建日志](../.tmp/draft-phase1-archive-2026-11-30/regression/desktop-build.log)
- 草稿 Rust 源码与原验收候选哈希一致。复跑已编译并补入 Common Controls v6 清单的隔离测试程序，19 项草稿契约通过。原 Cargo 测试程序在 Windows 启动返回 `0xc0000139`。[契约测试日志](../.tmp/draft-phase1-archive-2026-11-30/regression/rust-draft-contract.log)
- 阶段一原候选生成了本地 Windows x64 QA 包。禁网 Windows Sandbox 使用 WebView2 158.0.4370.45，通过可见界面核验绘画、加蒙版、翻转、画板保存、重开和魔棒选中笔迹。沙盒缺少应用依赖的 VC++ DLL，使用已验证的应用本地运行库后启动。CDP 端口未监听，改用界面自动化注入鼠标输入。[Windows 回执](../.tmp/draft-phase1-archive-2026-11-30/windows/manual-webview2-smoke.md) · [本地 QA 包](<../.tmp/draft-phase1-archive-2026-11-30/windows/Bowerbird Draft QA_26.11.2902_x64-setup.exe>)

macOS 本轮按用户要求跳过。Windows 真实数位笔压感和倾斜、高频输入与焦点、2048／4096 十图层长时间性能及峰值内存继续待验。[实机清单](../dev-doc/DRAFT-EDITOR.md#实机测试清单)

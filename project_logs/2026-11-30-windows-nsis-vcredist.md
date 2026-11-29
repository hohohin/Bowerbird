# Windows x64 NSIS 运行库与首次启动验收

2026-11-30，本地发布模式候选从 `16ad790b` 与本次安装器改动构建。公开版 26.11.2902 缺少 VC++ x64 运行库引导。主程序导入 MSVCP140.dll，普通安装的登录状态重置钩子会先调用主程序，所以干净系统可能在安装时就停住。[公开包复核](../dev-doc/DESKTOP-UPDATES.md#windows-26112902-已公开发布2026-11-29)

Windows x64 Tauri 打包从本机 Visual Studio Build Tools 暂存签名有效的微软原版 Redistributable。NSIS 检查注册信息和系统 DLL 版本，需要时离线安装并复查，随后写入应用文件及运行登录重置钩子。既有 `verify-installer.ps1` 从成品包核对微软签名、架构和版本。[Windows 打包](../Windows/README.md#构建安装包) · [微软部署说明](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files)

## 验证

- TypeScript、Vite 生产构建、Rust 发布模式编译及 Tauri x64 NSIS 封包通过。安装包校验接受本地候选，并拒绝缺少引导的公开旧包。
- Windows 11 Sandbox 10.0.26100.0，网络关闭。启动时未注册 VC++ x64 且系统无所需 DLL。预装微软签名的 WebView2 158.0.4370.45 后复查未引入 VC++。完整 NSIS 静默安装返回 0、耗时 252.8 秒，自动安装 VC++ x64 14.44.35211.0。登录重置完成，待重置标记已清除。
- 首次启动显示 Bowerbird 原生窗口。使用 Windows 无障碍树和沙盒截图确认 WebView2 已渲染素材库首页、项目导航与创作区。主程序从系统目录加载 MSVCP140.dll、VCRUNTIME140.dll 和 VCRUNTIME140_1.dll。独立 NSIS 钩子夹具首次执行成功，第二次识别已满足的运行库并跳过重复安装。中英文安装钩子夹具验证普通安装重置和 `/UPDATE` 保留登录。
- 沙盒保持默认系统策略。初次探针超时后延长等待，微软原版运行库的两个 MSI 分别出现约两分钟的校验等待。[Windows Sandbox MSI 问题记录](https://github.com/microsoft/Windows-Sandbox/issues/68)

候选安装包 133369948 字节，SHA-256 为 `0A0EE80B30C7E7ADBCB27854D9DE8F1114A0E1CB8C8D1F1AE98A5DF4975B1777`。随包微软 VC++ x64 Redistributable SHA-256 为 `CC0FF0EB1DC3F5188AE6300FAEF32BF5BEEBA4BDD6E8E445A9184072096B713B`。本地实包、安装日志、无障碍树回执与首启截图保留在 `.tmp/windows-nsis-vcredist/`。

## 交付状态

本轮只生成未签名的本地 QA 包，公开版本及更新通道未切换。macOS 本轮跳过。Windows 真实数位笔与长时间压测继续待验。[草稿编辑器实机清单](../dev-doc/DRAFT-EDITOR.md#实机测试清单)

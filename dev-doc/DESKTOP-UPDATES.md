# 桌面自动更新：发布、验收与双端协作

本页集中维护自动更新的技术约定、发布操作和部署证据；[PROJECT.md](../PROJECT.md) 只保留项目级摘要及入口。更新代码、构建签名包、发布清单、排查双端差异前先读本页。

本地开发与打包见 [Windows](../Windows/README.md) 和 [macOS](../macOS/README.md)。早期 README 中的发版与跨端交接原文保存在 [平台历史记录](../project_logs/2026-11-22-desktop-platform-history.md)。

## Apple Silicon 26.11.2403 R2 测试包交接（2026-11-24）

经本轮确认，仅交付 ARM 本地签名测试包供另一终端统一发布。源码 `ac3d2e6a` 含 `dev@0d044e83`，SQLite 0062。原 Mac updater 签名已验，DMG 使用本地证书，未经 Apple 公证。R2 独立测试目录的 7 个对象均已完整回读。公网 ARM、Intel、Windows 的现役版本分别在交接期间复核为 26.10.801、26.10.1501、26.11.2402。[测试清单](https://pub-5e4c00c218cd4682b622cbab5e58563e.r2.dev/mac_package/testing/26.11.2403-aarch64-a3d3c340767d/darwin-aarch64-26.11.2403.json) · [安装包](https://pub-5e4c00c218cd4682b622cbab5e58563e.r2.dev/mac_package/testing/26.11.2403-aarch64-a3d3c340767d/Bowerbird_26.11.2403_aarch64-updater-installer.dmg) · [校验和](https://pub-5e4c00c218cd4682b622cbab5e58563e.r2.dev/mac_package/testing/26.11.2403-aarch64-a3d3c340767d/SHA256SUMS) · [Mac 验收与包哈希](../macOS/RELEASE-READINESS.md#安装包与更新归档)

## Windows 全量放行的手工验收

用备用 Windows 设备或隔离虚拟机。准备专用 Bowerbird 账号、至少 1,000 张图片的脱敏旧库副本、一份已连接文件夹和一个可拔插的测试外盘。旧库至少有一个保存过且含图片与连线的项目画板、一条历史任务，若已有在途任务也记下状态。先备份测试数据并记录旧版号、库和外盘路径、样本素材数、项目及任务标识。验证公开版本可用 26.11.1901 → 26.11.2003，实际全量候选另按其冻结版本复验。

本机发布目录中的 26.11.1901 安装包已核对 SHA-256 与历史发布记录一致。[旧版安装包](../Windows/dist/Bowerbird_26.11.1901_x64-setup.exe)

| 步骤 | 操作 | 通过条件 |
|---|---|---|
| 1. 记录旧版基线 | 安装并运行旧版，登录专用账号，打开库、外盘连接和画板，保留历史或已在途的任务标识。 | 样本能预览，画板含已保存内容，账号与任务可查。 |
| 2. 从应用内更新 | 历史版本沿用设置内的安装入口。验收带直接安装图标的候选版时，等下载圆环切换为蓝色安装图标。在运行本地生成卡片时点击，先取消并确认卡片继续运行，再选择「安装并重启」。另用空闲项目验证直接安装。记录下载开始、安装提示和重启后首屏时间。 | 两个入口均在有本地生成时要求确认，空闲时直接安装。重启后更新卡显示目标版本。 |
| 3. 验证登录和 SQLite | 首次重启后打开账号面板、历史任务和旧项目，退出应用再正常打开一次。关闭应用后，用 SQLite 打开测试索引目录里的 `library.db` 副本并执行 `PRAGMA user_version;`。装有命令行工具时可运行 `sqlite3 -readonly "测试副本路径\library.db" "PRAGMA user_version;"`。 | 登录和已有会话保持，未提示重新登录。26.11.2003 应返回 60，库与项目可读，无迁移错误。 |
| 4. 核对库、连接和画板写入 | 核对样本素材数量和路径，预览图片与视频，在测试文件夹导入一张新图；修改一个测试画板、保存并重开。安全弹出测试外盘，再接回并恢复连接。 | 旧素材的记录和路径匹配，新素材可打开，画板改动保留。外盘断开时有明确状态，接回后可浏览原内容，无重复入库或丢项。 |
| 5. 核对任务和启动表现 | 用原历史任务标识重新查询结果；若有在途任务，观察原任务能否按同一标识恢复，不重复提交。用专用库副本另测文件工作区迁移重启，记录窗口可交互时间及白屏或无响应时长。 | 任务留在原项目，未重复下单。正常重启可交互。迁移若出现持续无响应、白屏、强制退出或数据不一致，保留日志并将该项记为失败。 |

回传每步的通过、失败或未测、旧版号和新版号、Windows 版本、库规模、迁移起止时间及错误截图或日志。测试中的账号、素材和任务标识可脱敏。已有隔离 SQLite 0060、7 项迁移、NSIS 两种语言钩子和清单验签通过，实际应用内更新及大库结果记录于本节。

全量候选包另验 WebView2 的探索和 CSP。打开出现过问题的网站，滚动后分别点击链接、按钮和输入框，再打开及关闭应用弹层，确认遮挡时网页不响应、弹层关闭后恢复。候选包还需验证本机图片、音频、视频、截图窗口、Plate 文档编辑与导出、画板和 Cloud 入口。若点击失效或资源加载失败，记录站点、WebView2 版本、应用版本、发生前的操作和截图。

2026-11-20 已生成桌面 26.11.2003 的 CSP 与转录本地 QA 包，以 `de0e3539` 为基础冻结指定源码。包内可执行文件为 x64，NSIS 安装包 SHA-256 为 `451f296a52f752cc77c1a7a1b6fcb3bb5c55f1182d126f695aab10cff364f309`。此包仅供隔离机手动检验，未签名，版本号与公开包相同。26.11.1901 的应用内更新仍指向公开 26.11.2003，两次验收分别留证。[本地 QA 安装包](../.tmp/ga-windows-qa/Bowerbird_26.11.2003_x64-QA-UNSIGNED-setup.exe)

第二份本地 QA 包增加了共享只读来源的画板连线修复，SHA-256 为 `87ee52bf27eee4b1c30206f2cca0bee387f701567ef73ff1700a993868fe7f6a`。冻结源码的 TypeScript、生产构建和三组工作流界面回归通过。安装包静态核对 x64、SQLite 0060、英语及简中、更新钩子和 81 个资源路径。包仍为未签名的 26.11.2003，供隔离机手动验收。两份 QA 包、历史签名包和各自回执均保留，复用的 Cargo 构建缓存已被重编产物更新。[第二份 QA 安装包](../.tmp/ga-windows-qa-workflow/Bowerbird_26.11.2003_x64-QA-WORKFLOW-UNSIGNED-setup.exe) · [静态验收回执](../.tmp/ga-windows-qa-workflow/candidate-report.json)

2026-11-21 在独立源码和 Cargo 目录生成 Windows 26.11.2100 x64 本地 QA 包。与第二份 QA 逐文件核对，产品源码仅调整 Tauri 版本，另纳入四组回归脚本及共用登录夹具的修改。该冻结源码的 TypeScript、Vite 生产构建、Rust 发布构建和九组 Chromium 模拟 IPC 回归通过。安装器和包内主程序均为 26.11.2100，静态核对 81 个资源路径、简中与英语、`/UPDATE` 钩子、CSP、扩展 0.5.2 及 SQLite 0060。安装包为 108,608,731 字节，SHA-256 为 `ae99c4ff94be4da3933dcf1db8987e23c99f19ded96e0abbe66ff005e2ab0bc5`。[26.11.2100 本地 QA 安装包](../.tmp/ga-win-qa-26.11.2100/Bowerbird_26.11.2100_x64-GA-QA-UNSIGNED-setup.exe) · [静态验收回执](../.tmp/ga-win-qa-26.11.2100/candidate-report.json)

26.11.2100 保留客户端的更新验证公钥，安装器及主程序的 Authenticode 状态均为 `NotSigned`，供隔离机手工安装。旧版应用内更新按上表走仍有签名的公开 26.11.1901 → 26.11.2003。手工安装 26.11.2100 后，执行以下增量验收并单独记录该包的 SHA-256 和结果。

| 操作 | 通过条件 |
|---|---|
| 按前述步骤打开探索、媒体预览、截图与 Plate 文档导出。 | WebView2 中正常点击和拖图，遮挡弹层生效，图片／音视频与截图可见，文档可编辑并导出。 |
| 在当前转录服务关闭的账号下，打开一个新视频，再切换到包含新视频的文件夹或项目。若库已有文稿或原任务，沿用原视频进入文稿页。 | 新视频和相应范围无新增转录入口。已有文稿可查看和按句跳转，既有任务可按原记录取回。 |
| 在测试画板上把同一图片或结果卡连给第一个下游，再从同一张卡连接第二个空闲下游，保存并重开项目。只需建卡和连线。 | 两条连线同时存在，来源素材引用相同，重开后两条连线和各自下游仍可见。 |

macOS 的双架构回执单独维护。[macOS 全量发布验收](../macOS/RELEASE-READINESS.md)

### Windows 全量候选的自动化回执

在同一冻结候选上保留桌面 TypeScript、Rust、安装包验签与更新网关回执。界面回归取 `apps/desktop/scripts/` 下的 `account-billing-ui`、`explorer-ui`、`canvas-batch-delete-ui`、`canvas-notes-ui`、`canvas-workflow-ui`、`video-preview-panels-ui`、`video-transcript-batch-ui` 现行脚本，使用合成素材和模拟 IPC。对话、充值、Cloud 生图和视频的真实服务结果另按对应专项验收。

2026-11-20 工作树回归中，以上七组及共享来源的统一加号连接和完成触发均通过。额外四组历史脚本也已修复并分别在第二份冻结 QA 源和当前工作树重跑通过。账号夹具补齐 `quick_transfer_status`，验证报错脱敏与浏览器重试。画板草稿等待缩放矩阵提交，核对落点、归属和失败重试。生成进度缩小 Vite 依赖扫描范围并处理冷启动和关停。连线建视频按组图当前显示的素材验证引用身份、撤销和重开。Windows 26.11.2003 原生测试二进制重跑工作流 42 项通过。正式候选及旧版真机升级仍需另行留证。

### Windows 发布者签名与更新验签

11 月 21 日重新核对 26.11.2100 隔离候选。安装器和包内 x64 主程序的版本、架构、SHA-256 与冻结报告一致。SignTool 对两者均报告无签名。在本机当前用户及本地计算机的个人证书库未发现可用的代码签名证书。正式签名需现有发布者签名入口或经确认的其他发布者签名方案。

同日核对免费签名路径。Microsoft Store 会为通过审核的商店 MSIX 免费重签，注册公司开发者可用微软的新免费入口并完成企业验证。商店签名只覆盖商店包。用户确认本轮 Windows 继续用官网 NSIS EXE、自有 updater 和 `/UPDATE` 登录保留，走可信发布者签名。正式签名入口仍待接入。微软列出的公开分发选项包括企业验证 OV 代码签名，私钥由硬件令牌或 HSM 管理，成品同时验 Authenticode 信任链和原 Tauri 更新签名。[微软签名选项](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options) · [中国区 OV 示例](https://www.globalsign.cn/shop/code-signing)

用现行 Tauri CLI 2.11.4、真实 Bowerbird NSIS 模板、Windows SDK SignTool 及两套隔离测试密钥验证顺序。Tauri 写入 NSIS 标记后先签包内主程序，使用本次签名设置处理 NSIS 组件和临时卸载程序，再签最终安装器，最后为最终字节生成 Tauri 更新 `.sig`。解包主程序与签名回执哈希相同。分别篡改安装器和主程序时，Tauri 验签拒绝安装器，Windows Authenticode 将主程序判为 `HashMismatch`。测试使用自签证书且未加公用时间戳。正式构建可用既有 `--config` 注入 `bundle.windows.signCommand`，签名命令须兼容 NSIS 在临时目录生成的卸载程序。既有更新私钥通过受控 `TAURI_SIGNING_PRIVATE_KEY` 提供，可指向签名机的密钥文件，验证通过前不允许上传成品。正式验收须对最终 EXE 及其包内主程序做 `signtool verify /pa /tw` 并核对所选组织发布者及时间戳，再用现有更新公钥核对最终发放字节，最后执行 Windows 手工验收。[Tauri 配置](https://v2.tauri.app/reference/config/#signcommand) · [SignTool 验证](https://learn.microsoft.com/windows/win32/seccrypto/signtool)

发布方确认暂无现成签名资源，用户暂缓 OV 采购。官网 EXE 继续按企业发布者签名准备。2026-11-21 核查到 Certum 标准云签名公开价 €209 起，需确认实际公司主体、核验方式及含税报价。腾讯云现行基础代码签名指南公开价 ¥6,800／年，线下确认。采购、主体核验及实际签名入口尚未办理。[Certum 产品与报价](https://shop.certum.eu/standard-code-signing-in-the-cloud.html) · [腾讯云购买指南](https://cloud.tencent.com/document/product/1369/51170)

公开 26.11.2003 安装包的 Tauri updater 签名已通过原公钥验签。同一字节的安装包在本机复核为 Authenticode `NotSigned`，没有发布者证书或时间戳。仓库当前 Windows 构建配置未指定 `certificateThumbprint` 或 `signCommand`，本机构建环境也未发现可用的代码签名证书。正式候选须由发布团队提供获授权的发布者签名入口、预期发布者身份和时间戳策略。[Windows 签名配置](https://v2.tauri.app/distribute/sign/windows/) · [现有构建入口](../Windows/build.ps1)

在同一冻结源码上，待 Tauri 完成包内主程序的 NSIS 标记等字节调整，再签署主程序并将其装入安装包。主程序与安装器均须有有效时间戳。对完成 Authenticode 的最终安装器字节生成 Tauri updater `.sig`、计算 SHA-256，再生成更新清单。改动安装器字节后重做对应签名、验签和哈希回执。版本仍按本页发布流程同步并使用 [安装包预检](../Windows/verify-installer.ps1) 核对安装器及包内主程序版本和 x64 架构。[Tauri 更新签名](https://v2.tauri.app/plugin/updater/)

- **Windows Authenticode。** 对最终安装器和从该包提取的 `bowerbird-desktop.exe` 分别运行 `Get-AuthenticodeSignature -LiteralPath $File` 和 Windows SDK 的 `signtool verify /pa /all /v /tw $File`。要求 PowerShell 状态为 `Valid`、SignTool 退出码为 0，签名者与批准的发布者匹配且时间戳有效。留存文件名、SHA-256、发布者证书主题及指纹、证书链、时间戳和验签原始输出。[Microsoft SignTool](https://learn.microsoft.com/windows/win32/seccrypto/signtool)
- **Tauri updater。** 在对应冻结版本工作区保留最终安装包及相邻的 `.sig`，运行 `node Windows/update-manifest.mjs --inspect $Installer`，用客户端内置更新公钥验签。留存版本、`windows-x86_64`、安装包 SHA-256、验签结果和清单对应签名字段。公网读回按批准的分发流程复验最终字节，核对下载包 SHA-256 和清单签名。[本机验签入口](../Windows/update-manifest.mjs)

自 2026-11-21 起，Windows 官网发布按用户授权在缺少 Authenticode 时继续，保留 Tauri 更新签名和公网安装包完整回读验签。下文可信发布者签名验收用于接入该能力时。

## Windows x64 NSIS 运行库

2026-11-30 的源码修复在 x64 NSIS 中内置 Visual Studio Build Tools 提供的微软签名 VC++ v14 Redistributable。安装器先检查已注册的 x64 运行库和系统 DLL 版本，缺少所需版本时安装随包运行库。复查通过后才复制应用文件和执行普通安装的登录重置。应用内更新复用运行库检查，并继续保留登录。

发布模式本地候选在断网的干净 Windows 11 Sandbox 通过安装及首次启动验证。沙盒先就绪微软独立版 WebView2，Bowerbird 安装器随后自行安装 VC++ x64 14.44.35211，并成功启动加载系统运行库的桌面窗口。[验收回执](../project_logs/2026-11-30-windows-nsis-vcredist.md) · [打包说明](../Windows/README.md#构建安装包)

## Windows 26.12.501 已公开发布（2026-12-05）

冻结源码 `160ab1f34`，标签 `v26.12.501`，SQLite 0069。本地 Agent 可读取导入到当前 Agent 卡的配方卡片、配方直接连接的参考卡片，以及直接连入 Agent 的卡片。可以复制已导入且支持复制的配方卡片，原卡保留。

TypeScript、Vite 生产构建、本机 DSH、画板批量删除、画板剪贴板及安装器静态检查通过。画板工作流的接收器菜单和 Codex 卡片图片输出的两项浏览器超时在 26.12.405 同一步骤复现。Rust 专项验证 Codex 和 DSH 的工具注册、导入配方及直接连入卡片的读取范围、复制和撤销。Rust 原生累计 1791 项通过，79 项按配置忽略。其中 1 项首轮失败，使用同一测试程序定向复测通过。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `3fa47314c68aac248e5bc78c12869b5a2a5938c6b29fb89663d395cb1e21261a`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.405 的官网目录 `/opt/bowerbird/website-releases/20261204-windows-26.12.405`，隐私政策和服务条款两页按线上原文哈希验收。断网 Windows Sandbox 从 26.12.405 通过 NSIS /UPDATE 升级，26.12.501 窗口正常打开，合成 CLI 配置保留。真实账号在旧客户端点击更新仍待实机验证。回执目录 `.tmp/release-windows-26.12.501/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.501_x64-setup.exe)

## Windows 26.12.405 已公开发布（2026-12-04）

冻结源码 `2a4d248a2`，标签 `v26.12.405`，SQLite 0069。本地 Agent 可以读取画板上的卡片，也可以在当前画板中复制选定卡片，方便基于已有内容继续创作。

TypeScript、Vite 生产构建、本机 DSH 界面、画板分区与安装器静态检查通过。Codex 和 DSH 的工具注册、卡片读取、复制、回执重放和撤销由 Rust 专项覆盖。旧版 26.12.404 和本候选均复现强制颜色模式的 Tab 焦点断言，以及工作流模拟的三项失败。Rust 原生累计 1790 项通过，79 项按配置忽略。其中 1 项首轮失败，使用同一测试程序定向复测通过。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `f21aaace69638b8f182eaa2de21570f5a76ad9bd2b86f3b0f00a30cd7b8901d1`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.404 的官网目录 `/opt/bowerbird/website-releases/20261204-windows-26.12.404`，隐私政策和服务条款两页按线上原文哈希验收。断网 Windows Sandbox 从 26.12.404 通过 NSIS /UPDATE 升级，26.12.405 窗口正常打开，合成 CLI 配置保留。真实账号在旧客户端点击更新仍待实机验证。回执目录 `.tmp/release-windows-26.12.405/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.405_x64-setup.exe)

## Windows 26.12.404 已公开发布（2026-12-04）

冻结源码 `fb8f912d7`，标签 `v26.12.404`，SQLite 0069。优化大型素材库和 4K 视频的批量分析，减少核对等待，实时显示处理进度。素材卡片会标记已分析的视频。

TypeScript、Vite 生产构建、桌面专项回归与安装器静态检查通过。Rust 原生累计 1784 项通过，79 项按配置忽略。其中 1 项首轮失败，使用同一测试程序定向复测通过。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `e664eb4a55cd6a11255947dcf10b6bf44579916cddf471fe87be97410d78d174`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.403 的官网目录 `/opt/bowerbird/website-releases/20261204-windows-26.12.403`，隐私政策和服务条款两页按线上原文哈希验收。断网 Windows Sandbox 从 26.12.403 通过 NSIS /UPDATE 升级，26.12.404 窗口正常打开，合成 CLI 配置保留。真实账号在旧客户端点击更新仍待实机验证。回执目录 `.tmp/release-windows-26.12.404/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.404_x64-setup.exe)

## Windows 26.12.403 已公开发布（2026-12-04）

冻结源码 `7eeb599f0`，标签 `v26.12.403`，SQLite 0069。外接盘更换盘符后支持自动重新连接；修复失联文件夹手动重新定位无反应、状态未恢复及「更多」菜单全部被禁用的问题；修复断开连接后重新建立连接时大视频读取缓慢，并保留重定位视频的缩略图与指纹缓存。

TypeScript、Vite 生产构建（含扩展 0.5.3 与 Cloud 路由契约 2/2）、四组桌面专项回归（`catalog-cache` 13/13、`connected-collections-ui`、`connection-reconnect-ui`、`catalog-cache-ui` 4/4）与安装包静态检查通过。Rust 原生累计 1770 项通过，79 项按配置忽略，其中 1 项首轮因宿主路径受限失败后由同一测试程序在 `%TEMP%` 隔离路径定向复测通过。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `c0697790ba933953fe441e634cf3a9e291085c56ddddb988aa5039670b5c4146`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.402 的官网目录 `/opt/bowerbird/website-releases/20261204-windows-26.12.402`，隐私政策和服务条款两页按线上原文哈希验收。断网 Windows Sandbox 从 26.12.402 通过 NSIS /UPDATE 升级，26.12.403 窗口正常打开，合成 CLI 配置保留。物理 USB 外接盘换盘符重连及真实账号在旧客户端点击更新仍待实机验证。回执目录 `.tmp/release-windows-26.12.403/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.403_x64-setup.exe)

## Windows 26.12.402 已公开发布（2026-12-04）

冻结源码 `27129f3c3`，标签 `v26.12.402`，SQLite 0068。画板播放线导出支持调整画幅比例，并与分辨率和审片监视器实时联动。

TypeScript、Vite 生产构建（含 Cloud 路由契约 2/2）、四组桌面专项测试（`sequence-export-resolution` 10/10、`canvas-video-sequence-ui`、`canvas-sequence-playback` 及扩展打包检查）与安装包静态检查通过。Rust 原生累计 1749 项通过，79 项按配置忽略，其中 1 项首轮因宿主环境受限失败后由同一测试程序在 `%TEMP%` 隔离路径定向复测通过。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `5d98d75f17b5566d38d33c1592d007a061f69afc12e3e69f732b1445655ddbe9`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.401 的官网目录 `/opt/bowerbird/website-releases/20261204-windows-26.12.401`，隐私政策和服务条款两页按线上原文哈希验收。断网 Windows Sandbox 从 26.12.401 通过 NSIS /UPDATE 升级，26.12.402 窗口正常打开，合成 CLI 配置保留。真实账号在旧客户端点击更新仍待实机验证。回执目录 `.tmp/release-windows-26.12.402/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.402_x64-setup.exe)

## Windows 26.12.401 已公开发布（2026-12-04）

冻结源码 `c07a83fb3`，标签 `v26.12.401`，SQLite 0068。画板播放线导出可选择分辨率。时间轴可直接试看和切换组图里的视频成员，切换支持撤销。

TypeScript、Vite 生产构建、三组桌面专项回归与安装器静态检查通过。Rust 原生累计 1749 项通过，79 项按配置忽略。其中 1 项首轮失败，使用同一测试程序定向复测通过。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `5ee7e4fcfdfdab907dbc6eff87350328d03afa709e4af198ba3aa40ffbedb113`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.304 的官网目录 `/opt/bowerbird/website-releases/20261203-windows-26.12.304`，隐私政策和服务条款两页按线上原文哈希验收。断网 Windows Sandbox 从 26.12.304 通过 NSIS /UPDATE 升级，26.12.401 窗口正常打开，合成 CLI 配置保留。真实账号在旧客户端点击更新仍待实机验证。回执目录 `.tmp/release-windows-26.12.401/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.401_x64-setup.exe)

## Windows 26.12.304 已公开发布（2026-12-04）

冻结源码 `88355c00b`，标签 `v26.12.304`，SQLite 0068。批量视频分析支持并行处理。改善口播转录、画面和逐镜分析的任务恢复，以及分析结果的标签保存。桌面批量分析支持三个视频并行，有空位时补入下一条。

TypeScript、Vite 生产构建、三组桌面专项回归与安装器静态检查通过。Rust 原生累计 1745 项通过，79 项按配置忽略。其中 1 项首轮失败，使用同一测试程序定向复测通过。配套生产 Worker 并发为 4，现役镜像断网回归 63 项通过，Edge 协议回归 10 项通过。[云端核验](../apps/cloud/DEPLOY.md#windows-2612304-配套视频分析核验)

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `5f5f22ff7718d6b3a4ae772b5057c41559b08114f7e521c7fbf44a06b0fedc1d`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.303 的官网目录 `/opt/bowerbird/website-releases/20261203-windows-26.12.303`，隐私政策和服务条款两页按线上原文哈希验收。断网 Windows Sandbox 从 26.12.303 通过 NSIS /UPDATE 升级，26.12.304 窗口正常打开，合成 CLI 配置保留。真实账号在旧客户端点击更新仍待实机验证。回执目录 `.tmp/release-windows-26.12.304/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.304_x64-setup.exe)

## Windows 26.12.303 已公开发布（2026-12-03）

冻结源码 `e998473d8`，标签 `v26.12.303`，SQLite 0068。批量视频可分别选择画面分析和口播转录，画面默认快速分析，并显示当前素材进度。静音音轨在计费前跳过，视频组件自检超时后自动重试。Windows FFmpeg／FFprobe 自检时每次等待上限为 60 秒，首次超时会重试一次。

TypeScript、Vite 生产构建、三组桌面专项回归与安装器静态检查通过。Rust 原生累计 1736 项通过，79 项按配置忽略。即梦 CLI 用例在宿主环境未能取得独立凭据，同一测试程序在断网沙盒复测通过。另行执行的两个用例验证了真实 FFmpeg 首装，以及静音 AAC 跳过、有声 AAC 继续处理。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `4501e2799f95843942b7800adcd21a71b20137e2adbfeb70fea5f8b6ee030364`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.302 的官网目录 `/opt/bowerbird/website-releases/20261203-windows-26.12.302`，隐私政策和服务条款两页按线上原文哈希验收。断网 Windows Sandbox 从 26.12.302 通过 NSIS /UPDATE 升级，26.12.303 窗口正常打开，合成 CLI 配置保留。真实账号在旧客户端点击更新仍待实机验证。回执目录 `.tmp/release-windows-26.12.303/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.303_x64-setup.exe)

## Windows 26.12.302 已公开发布（2026-12-03）

冻结源码 `a0ea9a6e9`，标签 `v26.12.302`，SQLite 0068。统一视频分析入口，可选完整分析或仅转录口播；逐镜结果支持时间戳跳转、素材搜索和打标签，视频处理组件支持按需安装。Windows 使用锁定的 LGPL 共享组件包。发版前已补齐首选 CDN 路径，完整回读 81,589,449 字节，SHA-256 为 `ee25bbe9f737686b2184ff119cada3f3db3371e73d9a5839c63feaee84537d4e`。首次下载、校验、解包和 FFmpeg／FFprobe 自检均通过。

TypeScript、Vite 生产构建、八组桌面专项回归与安装器静态检查通过。Rust 原生累计 1732 项通过，78 项按配置忽略。其中两项经复测通过：支付重试的模拟服务首轮返回 502，单独复测通过；即梦 CLI 的独立凭据用例在禁网 Windows Sandbox 中通过。默认忽略的真实媒体组件首装用例也已单独运行通过。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `1961d9290d13fcec89a62720fdc8c27c777f01fb6baa319002d03100679cf4be`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.301 的官网目录 `/opt/bowerbird/website-releases/20261203-windows-26.12.301`，隐私政策和服务条款两页按线上原文哈希验收。断网 Windows Sandbox 从 26.12.301 通过 NSIS /UPDATE 升级，26.12.302 窗口正常打开，合成 CLI 配置保留。真实账号在旧客户端点击更新仍待实机验证。回执目录 `.tmp/release-windows-26.12.302/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.302_x64-setup.exe)

## Windows 26.12.301 已公开发布（2026-12-03）

冻结源码 `5bf749a46`，标签 `v26.12.301`，SQLite 0068。视频批量分析支持逐镜报价、后台进度和镜头内容检索；改善视频预览与裁剪，新增画板时间轴缩放。Colab 测试账号可排列 GPU 优先级并选择是否回退至 T4，改善了连接保活和故障诊断。逐镜分析沿用已登记的试用账号。[生产 Worker 核验](../apps/cloud/DEPLOY.md#2026-12-03-生产逐镜分析-worker-核验)

TypeScript、Vite 生产构建、八组桌面专项回归与安装器静态检查通过。Rust 原生累计 1716 项通过，77 项按配置忽略。旧库迁移测试的预期版本由 0067 修正为 0068 后通过，画板内容和工作流保留。即梦 CLI 用例在禁网沙盒中复验通过。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `c1a6f608cb823538af6440e4b4e552186c5ecb5f77a5a015e6c7bbde4ce49c51`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.203 的官网目录 `/opt/bowerbird/website-releases/20261202-windows-26.12.203`，隐私政策和服务条款两页按线上原文哈希验收。断网 Windows Sandbox 从 26.12.203 通过 NSIS /UPDATE 升级，26.12.301 窗口正常打开，合成 CLI 配置保留。真实账号在旧客户端点击更新仍待实机验证。回执目录 `.tmp/release-windows-26.12.301/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.301_x64-setup.exe)

## Windows 26.12.203 已公开发布（2026-12-02）

冻结源码 `f68616759`，标签 `v26.12.203`，SQLite 0067。改善连接文件夹的缩略图排列、视频分析报价与批量范围，实时显示转录进度，修复部分网页视频的读取问题。Colab 接入限在线核验且 OAuth 配置有效的测试账号，真实账号端到端验收及 Google OAuth 审核待完成。

TypeScript、Vite 生产构建、五组桌面回归及安装器静态校验通过。视频分镜用例按实际项目选择器切换后复验通过。Colab 客体脚本在 Windows 上完成 8 项离线测试，1 项符号链接测试因宿主权限跳过。Rust 原生累计 1701 项通过，77 项按配置忽略。即梦 CLI 合成用例首次因宿主无法使用独立凭据而失败，同一测试程序在禁网 Windows Sandbox 中复测通过。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `46ae672fdf2fd18f6bbad0867d05d14e5dbc8b1cdac24f7ba82e004c1aec3b61`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.202 的官网目录 `/opt/bowerbird/website-releases/20261202-colab-legal-pages`，隐私政策和服务条款两页按线上原文哈希验收。旧版应用内升级仍待验证。回执目录 `.tmp/release-windows-26.12.203/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.203_x64-setup.exe)

## Windows 26.12.202 已公开发布（2026-12-02）

冻结源码 `f776dc59a`，标签 `v26.12.202`，SQLite 0067。修正 EXIF 方向影响的尺寸、缩略图和预览，改善目录折叠、标签与项目导航及视频批量入口。新生成卡沿用星标默认模型。失败的生成保留历史，画板隐藏空会话卡。本机 H3 允许一小时生成，超时后可按原任务恢复。视频计费配套源码在 dev，本次交付覆盖 Windows 下载和更新通道，生产视频计费以已在线 Cloud 能力为准。

Vite 生产构建、专项回归及安装器静态校验通过。Rust 原生累计 1633 项通过，77 项按配置忽略。复测记录见本地回执。

官网和 Windows 自动更新已切换，CDN 完整回读及 Tauri 验签通过，安装包 SHA-256 为 `cdbd383563d82bcf78db2c0a1999659fc5a119d7e4ca7b76f7b832b17f8a8f52`。按授权跳过应用安装器 Authenticode。回滚目标为 26.12.201。旧版应用内升级仍待验证。回执目录 `.tmp/release-windows-26.12.202/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.202_x64-setup.exe)

## Windows 26.12.201 已公开发布（2026-12-02）

冻结源码 `5884ccdb6`，带注释标签 `v26.12.201`，SQLite 0067。画板播放线支持剪辑、配乐、旁白和成片导出。桌面订阅与充值进入官网办理。修复了画板 Agent 卡片在模型列表读取失败时，过长的模型名遮住重试按钮的问题。

冻结提交通过 TypeScript、Vite、Cloud 路由契约、8 项播放线与声音逻辑测试、6 组 Chromium 界面回归。Rust 原生测试 1622 项通过，77 项按配置忽略。即梦 CLI 的合成用例在禁网 Windows Sandbox 复验。隔离机从公开 26.11.3001 安装并启动，经 NSIS `/UPDATE` 升至 26.12.201，再次启动并核对合成 CLI 配置保留。该用例覆盖原生安装器更新路径，真实账号及从旧客户端点击下载更新尚待实机验收。

首次隔离安装在旧版准备阶段达到四分钟等待上限，延长等待后完整复验。原生素材移出用例在标准 Windows `Temp` 目录通过。若把临时根目录改名为 `tmp-final`，当前实现会报告该文件移出失败，保留库内素材。

安装器与内置主程序的版本、x64 架构和微软 VC++ 运行库签名核对通过。沿用 Windows 官网授权跳过应用 Authenticode。CDN 完整回读为 133,663,281 字节，SHA-256 为 `30ad08b087c540637f85264539e863ac3c8dd54202303d244011a1cb97aa7cbf`。Tauri 公钥验签通过，修改单字节后签名校验失败。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.12.201_x64-setup.exe)

现役目录 `/opt/bowerbird/website-releases/20261202-windows-26.12.201`，回滚目标 `/opt/bowerbird/website-releases/20261202-web-pricing-billing`。候选、现役和公网回读通过。仅替换 5 个 Windows 下载与清单文件，保留两条 macOS 通道、官网收费页和网关。发布及回滚回执在 `.tmp/release-windows-26.12.201/`。

## Windows 26.11.3001 已公开发布（2026-11-30）

冻结源码 `b830ed0a9`，标签 `v26.11.3001`，SQLite 0065。草稿编辑器加入图层变换、混合模式、蒙版、魔棒、选区羽化和笔尖倾斜。修复单图层魔棒取样、画板触发卡与定时调度，以及本机 H3 的 Windows 路径。安装器内置微软 VC++ x64 运行库。

TypeScript、Vite 生产构建、草稿与触发调度定向回归、安装器静态校验通过。Rust 原生 1583 项通过，73 项按配置忽略。宿主环境受权限限制的即梦 CLI、Agent Z 用例用同一测试程序在禁网 Windows Sandbox 中复测通过。快传用例改用独立截图目录后复测通过。此前本地候选已通过干净 Windows 11 Sandbox 的离线安装及首启。真实数位笔、长时间绘画负载和旧版应用内升级仍待实机验证。

官网和 Windows 自动更新已切换。CDN 完整回读及 Tauri 验签通过。安装包 SHA-256 为 `b8bebbbf34e0f448f68d42a59e18c7f992f1953252b698a0deb24c6c78541831`。按授权跳过应用安装器的 Authenticode，内置 VC++ 运行库的微软签名已校验。回滚目标为 26.11.2902。回执在 `.tmp/release-windows-26.11.3001/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.3001_x64-setup.exe)

## Windows 26.11.2902 已公开发布（2026-11-29）

北京时间 19:41:53 公网核验通过，发布源码 `f55732749`（`v26.11.2902`，`main` 已 `--ff-only` 同步），SQLite 0065。包含 9 项桌面端体验、交互与性能优化提交：Toast/弹层/菜单/z-index 层级治理、编辑器丢弃/覆盖确认与截图 Esc 顺序、画板 Space/滚轮/Esc 边界、ModalShell IME/滚动条/快捷键收口、原生 confirm/select 替换、高频回流与空闲轮询清理、以及无障碍焦点/减少动态与 Bcoin 术语一致。未涉及 Rust、SQLite、Cloud、Worker、扩展或官网网关变更。

TypeScript、Vite 生产构建（含扩展 0.5.3 与 Cloud 路由契约 2/2）、安装器静态校验（`verify-installer.ps1`）及 9 组 `ux-p1/p2/p3` Chromium UI 回归（`creation-billing`、`editors-safety`、`overlays-library`、`canvas-wheel-space-keys`、`modal-scrollbars-keys`、`zindex-layers`、`a11y-motion-terms`、`native-controls-modals`、`perf-polling-reflow`）全部通过。Rust 原生单元测试在隔离 `APPDATA`（含 `cli-runtime/26.11.2902`）下累计 **1573 通过、0 实际失败、73 按配置忽略**（外置工作树 CRLF 检出仅影响 `document_state` 夹具测试，冻结构建由 `git -c core.autocrlf=false archive` 保持 LF）。

官网和 Windows 自动更新已切换至 `/opt/bowerbird/website-releases/20261129-windows-26.11.2902`（仅改 5 个 Windows 文件，其余 90 个文件、Mac 清单、网关与 Nginx 原样保留；回滚目标 `/opt/bowerbird/website-releases/20261129-windows-26.11.2901`）。候选（4174）、现役（4173）及公网（`https://bowerbird.cn`）三轮核验（含 14 项 Cloud 路由检查）全部通过。CDN 安装包完整回读并通过 Tauri 验签，安装包 `109,378,988` 字节，SHA-256 为 `e35a6da93189a4b1daba21380bec20c9dec28e65f999020f33a5bb53c9e72c52`。按授权跳过 Authenticode。旧版应用内安装及重启待实机验证。回执见 `.tmp/release-windows-26.11.2902/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2902_x64-setup.exe)

2026-11-30 复核与 CDN 回读 SHA-256 一致的 26.11.2902 x64 正式 NSIS 安装包。包内未发现 VC++ Redistributable 或 `MSVCP140.dll`，发布标签的依赖引导只处理 WebView2。解包后的 `bowerbird-desktop.exe` 直接导入 `MSVCP140.dll`。普通安装的安装后钩子会调用主程序完成 `--reset-install-auth`，因此 VC++ v14 x64 运行库须在调用前可用。对应的源码修复与沙盒回执见本轮验收。[运行库验收](#windows-x64-nsis-运行库)[安装模板](../apps/desktop/src-tauri/windows/installer.nsi) · [安装后钩子](../apps/desktop/src-tauri/windows/installer-hooks.nsh) · [微软运行库部署说明](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files?view=msvc-170)

## Windows 26.11.2901 已公开发布（2026-11-29）

北京时间 08:56:17 公网核验通过，发布源码 `7926a60ea`（`v26.11.2901`，`main` 已 `--ff-only` 同步），SQLite 0065。包含 H3 图片提示词 `<Picture N>` 对齐与「自动优化提示词」扩展至触发器/整条工作流/循环、触发器卡多态形态与拖轮定时、画板悬停高亮关联连线、以及角色声音脚本标题/语言选择/IME 输入修复。配套 VPS 挂载文本 Skill `/opt/bowerbird/agent-worker/src/skills/text/h3-image-prompt/SKILL.md` 及 `agent-worker-generation-worker-1` 容器内读回 SHA-256 均为 `1d5a242de028eb064899c01235af535ba22d9cb244a9a88f96b6935f0062f604`（10,044 字节），与冻结源码逐字节一致。

TypeScript、Vite 生产构建（含扩展 0.5.3 与 Cloud 路由契约）、安装器静态校验、2 组桌面逻辑单测（`workflow-auto-connect` 27/27、`voice-card` 4/4）、4 组桌面 Chromium UI 回归（H3 提示词优化、触发器与定时、连线悬停高亮、角色声音与 IME）及 Worker H3 Skill 专项（10/10）通过。Rust 原生单元测试在隔离 `APPDATA`（含 `cli-runtime/26.11.2901`）下累计 **1573 通过、0 实际失败、73 按配置忽略**（外置工作树 CRLF 检出仅影响 `document_state` 夹具测试，正式打包由 `git -c core.autocrlf=false archive` 冻结 LF 源码）。

官网和 Windows 自动更新已切换至 `/opt/bowerbird/website-releases/20261129-windows-26.11.2901`（仅改 5 个 Windows 文件，其余 90 个文件、Mac 清单、网关与 Nginx 原样保留；回滚目标 `/opt/bowerbird/website-releases/20261127-windows-26.11.2702`）。候选（4174）、现役（4173）及公网（`https://bowerbird.cn`）三轮核验（含 14 项 Cloud 路由检查）全部通过。CDN 安装包完整回读并通过 Tauri 验签，安装包 `109,368,637` 字节，SHA-256 为 `e3b306ae0556dfdb9f0fe976a41985cefd84086f065afb75267e5123802d33fc`。按授权跳过 Authenticode。旧版应用内安装及重启待实机验证。回执见 `.tmp/release-windows-26.11.2901/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2901_x64-setup.exe)

## Windows 26.11.2702 已公开发布（2026-11-27）

北京时间 14:23:04 公网核验通过，发布源码 `d4e06ed32`（`v26.11.2702`，`main` 已 `--ff-only` 同步），SQLite 0065。包含画板拆分与对齐/撤销重做/剪贴板（`0065_canvas_workflow_runs.sql`）、局域网快传目标与状态改进、视频逐镜复刻与画面分析（配套官网网关 `visual-input.mp4` 路由，SHA-256 `83f05052b959cb080fd9004ba6b9a337debe52990495a89f53657046be289d3c` 已在线生效），以及 26.11.2701 候选的本机角色声音与 H3 环境准备增量。

TypeScript、Vite 生产构建、安装器静态校验、官网路由与更新测试（32/32 + 路由健康）、3 组桌面逻辑单测（对齐 11/11、撤销重做 5/5、快传状态 4/4）通过。Rust 原生单元测试在隔离 `APPDATA`（含 `cli-launcher.exe` / `cli-registry.dll`）下累计 **1571 通过、0 失败、73 按配置忽略**。

官网和 Windows 自动更新已切换至 `/opt/bowerbird/website-releases/20261127-windows-26.11.2702`（回滚目标 `/opt/bowerbird/website-releases/20261127-library-shot-gateway`）。CDN 安装包完整回读并通过 Tauri 验签，安装包 `109,357,179` 字节，SHA-256 为 `596c402a9639c16a3386c1ec36afcb3121395d3f8d605d64d9603d42726a0290`。按授权跳过 Authenticode。旧版应用内安装及重启待实机验证。回执见 `.tmp/release-windows-26.11.2702/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2702_x64-setup.exe)

## Windows 26.11.2701 发布候选（2026-11-27）

冻结源码 `3dd8a0fed`，SQLite 0062。候选包含本机角色声音常驻推理和长文本、配音回执恢复、H3 取消环境准备，以及画板粘贴、运行锁定和视频恢复。Cloud 付费和逐镜试用沿现有门控。

TypeScript、生产构建、桌面定向回归及 6 项 Python 声音测试通过。Rust 1551 项通过、73 项按配置跳过、2 项仍失败。即梦离线 CLI 用例因当前执行环境拒绝私有注册表访问而中止，独立的合成注册表夹具同样收到 Windows 错误 5。Agent Z 桥接夹具写入返回 Windows 错误 5。定向结果及环境错误见 `.tmp/release-windows-26.11.2701/`。

本地 NSIS 安装包通过版本、架构和 Tauri 更新签名校验，SHA-256 为 `bea04168dab10ef110120a4a0a928fca6417a7e9212ae769f32c8a77aa69e94e`。更新清单生成器要求此哈希对应完整通过的测试记录，候选停在本地。官网和 Windows 自动更新继续提供 26.11.2602。待 Windows 权限环境复测通过后再晋级并创建发布标签。

## Windows 26.11.2602 已公开发布（2026-11-26）

发布源码 `de7bd4907`，SQLite 0062。素材库与探索入口并入画板分屏控制区，画板缩略图使用独立尺寸偏好，抽屉宽度变化时保留可见素材的位置。

TypeScript、Vite 生产构建、安装器静态校验、画板及导航定向回归通过。Rust 原生全量 1519 项通过，70 项按配置忽略。

官网和 Windows 自动更新已切换。CDN 完整回读并通过 Tauri 验签，安装包 SHA-256 为 `2340ebfa8015917ff1be8f76eadf14754331a383f0ced3a208a4814d29a51b16`。按授权跳过 Authenticode。回滚目标为 26.11.2601，旧版应用内安装及重启待实机验证。回执见 `.tmp/release-windows-26.11.2602/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2602_x64-setup.exe)

## Windows 26.11.2601 已公开发布（2026-11-26）

发布源码 `66f252e76`，SQLite 0062。探索图片和视频采集失败时，通知和采集记录显示具体原因。已入库的素材重试时沿用原件，继续未完成的交付。源码包含 macOS 探索桥接与烟测更新，Mac 原生编译和实机验收待完成。

TypeScript、Vite 生产构建、安装器静态校验、4 组探索定向回归通过。Rust 原生全量 1519 项通过，70 项按配置忽略。

官网和 Windows 自动更新已切换。CDN 完整回读并通过 Tauri 验签，安装包 SHA-256 为 `9f47927b17ca21df84f67332aa43889e32fe6df0d74322bd2c68973169cf4974`。按授权跳过 Authenticode。回滚目标为 26.11.2504，旧版应用内安装及重启待实机验证。回执见 `.tmp/release-windows-26.11.2601/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2601_x64-setup.exe)

## Windows 26.11.2504 已公开发布（2026-11-25）

发布源码 `3d725df56`。免费、未登录和 Pro 到期时均可编辑画板工作流，需 Pro 的卡片在执行时校验权益。Agent 支持取消启动中的任务，并改善状态恢复。画板改进运行中卡片的连线，Windows 本地 H3 改进内存处理。

TypeScript、Vite 生产构建和安装器静态校验通过。Rust 原生回归 1518 项通过，70 项按配置忽略。画板编辑与权限、Agent 停止、连线和项目状态同步通过定向回归。另跑的 H3 界面夹具已验证权益过期后可保存编辑，随后定位运行按钮超时。

官网和 Windows 自动更新已切换。CDN 完整回读并通过 Tauri 验签，安装包 SHA-256 为 `4b891b3f021bda071059c9ab781d64b81169aa0a39c79bf809cfc5a7afc4ddce`。按既有授权跳过 Authenticode。回滚目标为 26.11.2503，旧版应用内安装及重启待实机验证。回执见 `.tmp/release-windows-26.11.2504/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2504_x64-setup.exe)

## Windows 26.11.2503 已公开发布（2026-11-25）

北京时间 17:26:59 公网核验通过，发布源码 `b6581ad0a`，SQLite 0062。画板工具重新分组，改进卡片与快捷入口的可读性，重构画板状态、工作流运行及保存。[画板集成回执](../project_logs/2026-11-25-canvas-dev-integration.md)

Rust 首次测试编译因内存分配失败退出。降低测试调试信息和编译并行度后，原生全量 1517 项通过，70 项按配置跳过。TypeScript、Vite 生产构建和 5 组画板界面回归通过。另跑的顶部工具栏布局夹具等待「文件浏览器」按钮超时。

官网和 Windows 自动更新已切换。CDN 安装包完整回读并通过 Tauri 验签，SHA-256 为 `38737384e992ecc2b4babe3afe5b6e246010f717469680ac1b60f0abbf76af17`。按既有授权跳过 Authenticode。回滚目标为 26.11.2502，旧版应用内安装及重启尚待实机验证。回执见 `.tmp/release-windows-26.11.2503/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2503_x64-setup.exe)

## Windows 26.11.2502 已公开发布（2026-11-25）

冻结源码 `be645b167`。包含一级探索、素材库导航与搜索、扩展 0.5.3、视频分镜复刻、H3 及画板工作流改进。TypeScript、Vite 生产构建和 4 组界面回归通过。分组原生测试 1498 项通过，70 项忽略，Codex 取消用例原先将合成子进程的预检及启动限在 3 秒内，重跑超时。测试提交 8e58f149a 将就绪等待设为 20 秒，保留 3 秒取消断言。调整后该用例通过，产品源码和已签名安装包字节未变。

本地 NSIS 包通过版本、架构及 Tauri 更新签名校验，SHA-256 为 `f09cdf1616f177597345ba176eea8fdd4bc9323be5df91f47ab718450a4549b3`。按已授权方案跳过 Authenticode。首次尝试遇到 SSH 和对象存储 TLS 握手中断。重试已通过 SSH 只读核验并收到对象存储 HTTP 响应。北京时间 14:41:44，CDN 完整回读验签及官网、Windows 自动更新公网核验均通过。回滚目标为 26.11.2403。旧版应用内安装和重启尚待实机验证。日志位于 `.tmp/release-windows-26.11.2502/`。

## Windows 26.11.2501 发布候选（2026-11-25）

从远端 dev 的 81b8f53e8 创建隔离构建，版本提交 b7829f326。H3 与声音环境安装和诊断、工作流编辑恢复及折叠生成卡移除已随包构建。TypeScript、Vite 生产构建、3 组界面回归通过。首次原生测试 1464 通过、64 忽略、1 项 Codex 取消用例等待子进程启动超时。用同一冻结源码单独复跑该用例通过。第二次全量运行停滞于该用例，终止隔离测试副本。

本地 NSIS 安装包通过版本、x64 架构和 Tauri 更新签名校验，SHA-256 为 `4bf8ded562a43d8a8955039d273abb67ecf174b07351c5b7b6c3d152263df96e`。按既有授权跳过 Authenticode。对象存储 TLS 握手中断，生产 SSH 在密钥交换前关闭连接，CDN 上传与官网、自动更新切换待完成。构建及测试日志位于 `.tmp/release-windows-26.11.2501/`。

## Windows 26.11.2403 已公开发布（2026-11-24）

北京时间 18:02:59 公网核验通过，源码 `8aca9a8c2`，SQLite 0062。折叠生成卡可直接接线并撤销。音频选区裁剪按解码后的时间轴定位，保留受支持的 WAV 编码及位深，覆盖时同步刷新画板波形和时长。配套只读 MCP 分支控制台随存档推送。[源码和验证记录](../project_logs/2026-11-24-canvas-audio-mcp-archive.md)

冻结源码通过 TypeScript、Vite 生产构建、25 项接线测试、3 组桌面界面回归和 1439 项 Windows 原生测试，64 项按配置跳过。官网与 Windows 自动更新清单均指向 26.11.2403。CDN 安装包完整回读并通过 Tauri 更新签名校验，SHA-256 为 `b262ec184994df5a2be5c99f1fbdf1f491b1ada25635c5646c0ae4337350a43e`。按既有授权跳过 Authenticode。回滚目标为 26.11.2402，旧版应用内安装与重启尚待实机验证。回执见 `.tmp/release-windows-26.11.2403/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2403_x64-setup.exe)

## Windows 26.11.2402 已公开发布（2026-11-24）

北京时间 10:25:53 公网核验通过，源码 `7ce371ee0`，SQLite 0062。H3 提示词优化及写作 Agent 的参数错误提供中文处理提示。客户端支持实际参考槽数量，空槽优化依赖配套 Cloud 校验上线。TypeScript、Vite 生产构建、两组 H3 界面回归、8 项错误提示测试、1439 项 Windows 原生测试通过，62 项按配置跳过。

官网和 Windows 自动更新清单均指向 26.11.2402。CDN 安装包完整回读并通过 Tauri 更新签名校验，SHA-256 为 `a2bbb141fd71700e405fb121c450674069ec762f31b5f1314b99894108429426`。按既有授权跳过 Authenticode。回滚目标为 26.11.2401。旧版应用内安装及重启尚待实机验证。回执见 `.tmp/release-windows-26.11.2402/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2402_x64-setup.exe)

## Windows 26.11.2401 已公开发布（2026-11-24）

写作编辑器更新写作 Agent、选区工具栏、富文本草稿和分页 PDF 导出。画板更新 H3 提示词、视频参考和生成结果恢复。候选回归发现，手动优化完成后仍按视频生成等待产物，造成卡片无法编辑。已区分仅优化的步骤和自动优化后继续生成的步骤，优化完成后立即释放卡片。H3 完整界面回归和生成结果投影用例通过。Cloud DSH 增量预览沿 11 月 23 日独立发布记录。[云端回执](../apps/cloud/DEPLOY.md#2026-11-23-文本编辑器-cloud-dsh-增量预览已部署)

冻结产品源码 `ac64360df` 通过 TypeScript、Vite 生产构建、7 组界面回归与 1439 项 Windows 原生测试，62 项按配置跳过。CDN 安装包已完整回读并通过 Tauri 更新签名校验，SHA-256 为 `c82f63878ca490fbddc0a363a8f5653cf946d6295a9be8956cd57e81b41813ae`。按既有授权跳过 Authenticode。北京时间 01:39:04，官网和 Windows 自动更新清单的公网核验通过，回滚目标为 26.11.2304。旧版应用内安装及重启尚待实机验证。回执见 `.tmp/release-windows-26.11.2401/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2401_x64-setup.exe)

## Windows 26.11.2304 已公开发布（2026-11-23）

北京时间 20:51:07 公网核验通过，源码 `49409682a`，SQLite 0062。更新包括音频逐字文稿、选区试听和裁剪，文件夹总览与增量扫描，目录预览缓存，画板生成结果缩放，以及视频信息入口。视频画面分析的生产服务仍待关闭态部署与单独启价确认。[Cloud 部署范围](../apps/cloud/DEPLOY.md#素材库画面分析关闭态候选)

音频与视频分支合并后，部分视频调用沿用旧签名，原生编译报六处参数缺失。补齐视频用途，并在画面分析写回时复用事务内原件版本校验。冻结源码通过 TypeScript、Vite 生产构建和 1438 项 Windows 原生测试，62 项按配置跳过。桌面界面回归 8 组、目录缓存测试 10 项通过。

官网和 Windows 自动更新清单均指向 26.11.2304。CDN 安装包完整回读并通过 Tauri 更新签名校验，SHA-256 为 `df873fb5f712dd5effb5d00272ddbd37315fde19b3c6c254f4808b1e09d37c86`。按用户授权跳过 Authenticode。回滚目标为 26.11.2303，旧版应用内安装及重启尚待实机验证。回执见 `.tmp/release-windows-26.11.2304/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2304_x64-setup.exe)

## Windows 26.11.2303 已公开发布（2026-11-23）

北京时间 17:26:59 公网核验通过，源码 `fcc6f0654`，SQLite 0062。素材库侧栏支持独立折叠「项目」和「拼音 A–Z」，新增「全部项目素材」，「管理标签」移至侧栏底部。TypeScript、Vite 生产构建、三组桌面界面回归和 1418 项 Windows 原生测试通过，56 项按配置跳过。

官网和 Windows 自动更新清单均指向 26.11.2303。CDN 安装包完整回读并通过 Tauri 更新签名校验，SHA-256 为 `2f9cf1ce8f7938f46175c76c7995fee72b0ca137dfb97c07234c1243d14714b7`。按用户授权跳过 Authenticode。官网和 Windows 更新清单可回滚至 26.11.2302。旧版应用内安装和重启尚待实机验证。回执见 `.tmp/release-windows-26.11.2303/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2303_x64-setup.exe)

## Windows 26.11.2302 已公开发布（2026-11-23）

北京时间 16:14 公网核验通过，源码 `cc767d6f8`，SQLite 0062。顶栏验签后可直接安装并重启，折叠生成卡预览随图片或视频结果移动，模型菜单可引导配置自有订阅 GPT Image 2。冻结源码通过 TypeScript、Vite 生产构建和 1418 项 Windows 原生测试，56 项按配置跳过。五组 Chromium 回归在同产品源码的存档提交通过。[回归记录](../project_logs/2026-11-23-source-archive.md)

官网和 Windows 自动更新清单均指向 26.11.2302。CDN 安装包完整回读并通过 Tauri 更新签名校验，SHA-256 为 `3fc62d238994adcafa8e87efd004156cf82408a7b3d10a9ec20503a5bfd4436e`。按用户授权跳过 Authenticode。官网和 Windows 更新清单可回滚至 26.11.2301。旧版应用内安装、重启和真实在途任务恢复尚待实机验证。回执见 `.tmp/release-windows-26.11.2302/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2302_x64-setup.exe)

## Windows 26.11.2301 已公开发布（2026-11-23）

北京时间 14:32 公网核验通过，源码 `3a7077bf`，SQLite 0062。素材库改用常驻侧栏，图片标注保存后可继续编辑，截图可直接发送到画板。TypeScript、六组桌面界面回归和 1418 项原生测试通过，56 项按配置跳过。随源码存档的只读 MCP 术语表索引通过 28 项测试。

官网和 Windows 自动更新清单均指向 26.11.2301。CDN 安装包完整回读并通过 Tauri 更新签名校验，SHA-256 为 `b25edd66882c7f2fdc8cd1bc171bd580de7484551f6cb9ec2c53722afc2238a6`。按用户授权跳过 Authenticode。官网和 Windows 更新清单可回滚至 26.11.2201。旧版应用内安装和重启尚待实机验证。回执见 `.tmp/release-windows-26.11.2301/`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2301_x64-setup.exe)

## Windows 26.11.2201 已公开发布（2026-11-23）

北京时间 08:56 公网核验通过，源码 `4f682488`，SQLite 0062。H3 卡片支持对照查看原始提示词与优化稿，改进素材库导航和连接目录，顶栏可查看更新进度并进入安装。类型检查、四组界面回归和 1413 项原生测试通过，56 项跳过。

官网及 Windows 自动更新清单均指向 26.11.2201。CDN 安装包完整回读并通过 Tauri 更新验签，SHA-256 为 `c344e373ba259a03f5ede60cdd78856537fa1799e41e56aed61c086369e7ff0d`。按用户授权跳过 Authenticode。官网和 Windows 清单的回滚版本为 26.11.2103。旧版应用内安装与重启尚待实机验证。发布回执见 `.tmp/release-windows-26.11.2201/` 中的 `public-report.json`、`prepared.json` 和 `cdn-verified.json`。[Windows 安装包](https://cdn.bowerbird.cn/windows_package/Bowerbird_26.11.2201_x64-setup.exe)

## Windows 26.11.2103 已公开发布（2026-11-21）

北京时间 23:37:56 公网核验通过，源码 e2868795，SQLite 0062。大型项目打开、数据库锁等待、连接扫描及视频索引、采集落点反馈和设置入口更新。类型检查、三组界面回归和 1413 项原生测试通过，56 项跳过。按约定跳过 Authenticode，CDN 安装包完整回读并通过 Tauri 验签，SHA-256 为 34dc576d19b3cb20fc8cf29b65d6744cd18e065d2a2f2a4d2fa19aed907e5ae2 。官网可回退至 2102。未实测旧版升级重启。证据见 .tmp/release-windows-26.11.2103/。

## Windows 26.11.2102 已公开发布（2026-11-21）

北京时间 17:58 公网复核通过，源码 9205eba1，SQLite 0061。项目首屏优先、逐字转录阅读器、H3 多素材参考和结构化提示词、语义索引调度已发布。按现行约定跳过 Authenticode；CDN 安装包完整回读并通过 Tauri 验签，SHA-256 为 d53b93e3a76a12b3eceaf46713dcb0cc6a8b648477c286b5eb13e28182849c7f 。五组界面回归和 1402 项原生测试通过，55 项跳过。官网回滚版本 2101。未实测旧版升级重启。证据见 .tmp/release-windows-26.11.2102/。

## Windows 26.11.2101 已公开发布（2026-11-21）

北京时间 03:37:49 公网核验通过，源码 80dc5245。用户授权本版跳过 Authenticode，保留 Tauri updater 签名。CDN 完整回读并验签，SHA-256 为 87b809b80c7efc7104b3c80a84b85be1345eed16be71e16177352c942f3478ea 。官网与应用内更新已切换，回滚目标 20261121-cloud-capacity-8-4。原生测试 1382 通过、55 跳过。未做旧版实机升级重启。证据见 .tmp/release-windows-26.11.2101/。

## Windows 26.11.2003 已公开发布（2026-11-20）

北京时间 21:06:13 公网核验通过，源码 68e55d92。H3 参考录音、语义搜索调整和整段转录桌面入口已发布；本轮未启价。桌面类型检查、四组界面回归和 1378 项原生测试通过，55 项跳过。CDN 完整回读并验签，SHA-256 为 4fe7f3247f803156cc06f5dfb4000b94ac7a3b9f3ce10ebf41312d26b2671de8 。官网回滚目标为 20261120-file-speech-gateway，保留上一版网关。未做旧版实机升级重启。证据见 .tmp/release-windows-26.11.2003/。

## Windows 26.11.2002 已公开发布（2026-11-20）

北京时间 16:13:19 独立公网复核通过，源码 498829b8。画板保存兼容已有 H3 参考音频，恢复新建生图卡和其他画板编辑，保留原连线及运行历史。带录音的 H3 卡片仍须使用支持该功能的版本执行。42 项原生工作流专项、隔离浏览器建卡保存／重开／视频模型切换、TypeScript 和生产构建通过。旧拖线建视频脚本的组图参考预览断言在 2001 基线和 2002 候选均超时。

Windows x64 安装包 82,692,680 字节，SHA-256 为 `96ead0e4baa4fb40fc6cb6ccf7af0a35fb2aed699d7e6500c3bd2c6b79415a56`。CDN 完整回读与原更新公钥验签通过。官网只更新 Windows 下载相关的 5 个文件，其余 90 个文件逐字节核对一致。官网清单、双首页及 Mac 清单复核通过。现役 `/opt/bowerbird/website-releases/20261120-windows-26.11.2002`，可用 `rollback.sh` 回到 2001 官网。证据位于 `.tmp/release-windows-26.11.2002/`。旧版真实安装升级与应用重启仍待实机验收。

## Windows 26.11.2001 已公开发布（2026-11-20）

北京时间 12:02:12 公网复核通过，源码 33cbff6d。素材语义搜索、画布和素材菜单、采集原件定位与外拖、H3 视频卡参数和可选提示词优化已发布。类型检查、五组专项回归及 1366 项原生测试通过，53 项跳过。CDN 安装包完整回读并验签，SHA-256 为 2d91e149c58ce9d39a0f8edce42c15453bfed9240701a001adee2f392295ebb7 。官网回滚版本 1901；SQLite 迁移 0060。未实测旧版升级重启。发布证据见 .tmp/release-windows-26.11.2001/。

## Windows 26.11.1901 已公开发布（2026-11-19）

北京时间 12:41:23 公网核验通过，源码 9b649026。画板本机 Agent 提问与回答、视频整段及首尾帧引用、视频详情及生成会话面板已上线。类型检查及 1325 项原生测试通过，50 项跳过。CDN 完整回读及签名核验通过，SHA-256 为 99ac018fe58f5ca7c94ab5ae54c39343a06c2f542d1d8bdf92a903b34b9866b2 。官网回滚版本 1806。未做旧版实机升级重启。发布证据见 .tmp/release-windows-26.11.1901/。

## Windows 26.11.1806 已公开发布（2026-11-18）

北京时间 20:15:24 公网复核通过，源码 82fd40db。类型检查、H3 界面回归、1321 项原生测试通过，49 项跳过。CDN 完整回读与验签通过，安装包 SHA-256 为 `4543a0ae3a482300ab85143b60f89c22759f05690a2e2d18a386232945231b19`。官网可回退至 1805。Worker 多图提示词已热更新，容器挂载文件哈希与发布文件一致，备份位于服务器 /tmp/bowerbird-release-windows-26.11.1806/h3-before.md。未实测旧版升级重启或真实云生成。验收记录见 .tmp/release-windows-26.11.1806/。

## Windows 26.11.1805 已公开发布（2026-11-18）

北京时间 14:04:41 公网核验通过，源码 664c5b60。发布画板多选连线、维度入口与独立断开、提示词引用保护及即梦网页参考图上传确认。桌面类型检查、多选与维度界面回归、21 项自动连接测试和即梦网页回归通过。原生测试 1321 通过、49 跳过。安装包 108375711 字节，SHA-256 为 `030d4e3487df6f2e1f9ab1e612e4dd799b35db5269956c8e5411a1bcf4332f27`。2245 个构建输入、CDN 全量回读、签名及篡改拒绝已核验，未实测旧版升级重启。

官网现役目录 `/opt/bowerbird/website-releases/20261118-windows-26.11.1805`，可回退至 1804。候选、现役与公网清单、下载和网关均通过核验。证据见 `.tmp/release-windows-26.11.1805/`。

## Windows 26.11.1804 已公开发布（2026-11-18）

北京时间 12:08:12 公网核验通过，冻结源码 34a25e18。个人即梦 5.0 Pro、4.7、4.0 改走 CLI，只有 5.5 使用网页；修复网页重绘后参考图确认失败。安装包 108373064 字节，SHA-256 为 8f62fafc1a04f94775664c26adbacdb08ccd66eaeb1fa2accab553ea788b8264。CDN 完整回读、断点下载、签名和篡改拒绝通过。冻结原生测试 1321 通过，49 跳过。未发起真实生成或实机升级。

官网现役目录 /opt/bowerbird/website-releases/20261118-windows-26.11.1804；回滚目标 1803。候选、现役、公网三次核验均通过，Mac 清单不变。证据见 .tmp/release-windows-26.11.1804/ 中的 result.json、cdn-signature-verified.json 和 public-report.json。

## Windows 26.11.1803 已公开发布（2026-11-18）

北京时间 11:15:00 公网复核通过，源码 696f3ed0。修复画板维度连线保存、恢复和探索页非模态弹层误隐藏网页，更新 Pinterest 浮动导航。桌面类型检查、三组界面回归及原生测试通过（1321 通过、49 跳过）。核对 2243 个构建输入；安装包 108368603 字节，SHA-256 为 `f24fa29b6abd2394a052f50ab4bd261fab8745d4fed359151448869d5b12e8a8`。CDN 完整回读、签名及篡改拒绝通过。未实测旧版升级重启。

官网现役目录 `/opt/bowerbird/website-releases/20261118-windows-26.11.1803`，回滚版本 1802。候选、现役及公网的更新清单、下载和网关核验均通过。证据目录 `.tmp/release-windows-26.11.1803/`。

## Windows 26.11.1802 已公开发布（2026-11-18）

北京时间 09:57:26 公网核验通过，源码 24e87111。交付图片维度插入和拖线、参考图独立移除、反推任务通知、优化提示词后保留图库。桌面类型检查、四组界面回归和原生测试通过（1320 通过、49 跳过）。核对 2243 个冻结输入，安装包 108371364 字节，SHA-256 为 `a9494c225b2c5c333a72498025fcb4f9a539fdaf7d91b2b1289ae81b755a4d3a`。CDN 全量回读、签名及篡改拒绝通过。未实测旧版安装替换与重启。

官网现役目录 `/opt/bowerbird/website-releases/20261118-windows-26.11.1802`，可回退到同日 1801。候选、现役及公网三轮均通过清单、下载与网关检查。证据见 `.tmp/release-windows-26.11.1802/`。

## Windows 26.11.1801 已公开发布（2026-11-18）

用户授权另一会话完成后汇总范围直接发版，不再等确认。2026-11-18 02:09:11（北京时间）公网复核通过，最终桌面冻结源码 **57afb84044ed934630e9793c2a7d1a1878b87e5d**，兼容补丁及测试修订已同次流程推送。应用内更新说明沿用：**优化文件管理问题，提升使用体验；提高应用稳定性**。

发布范围：H3 图片／视频提示词优化历史、按原文重试、恢复原文或结果及未知任务原单查询；Agent 图片供应商（含 MiniMax H3 Image）、H3 text／reference／frames、普通视频逐卡模型／时长／分辨率及新旧客户端能力协商；DSH 模型／思考程度、Codex 实际默认选项；组图使用当前显示图片建立固定连接、表格插列与翻页按钮避让端点；Markdown 原件拖入画板；图片右键维度入口。H3 结果 Delete 未复现，未将测试补充写作行为修复。

配套 Cloud：**chat-proxy 11 → 12** 已 ACTIVE，七份发布文件回读匹配。以现役包定向增加 image_card_provider／video_card_options，保留现役普通聊天与 DSH 错误分支；工作区其他历史差异未覆盖线上。Worker **sha256:39faba7d53a529fa7e8274c05973070be0dc1a71ba705e604ec356dc3abbe158** 已运行，九份受控输入（其中 native 桥内容保持）逐份核对，配置／挂载／资源限制保持、restarts=0，五类队列切换前均为 0。Agent 空闲退避上限从 60 秒缩到 5 秒，减少任务开始前等待；未将其表述为模型正文生成提速。25 项断网 Worker 专项和四项合成 Edge 测试通过；旧 DSH 与普通 completion 均过滤未协商的视频字段，保留原模式／分辨率。先前续聊修复保持，见 [独立部署记录](../project_logs/2026-11-18-dsh-chat-resume.md)。本轮没有数据库迁移、密钥或收费开关变更。

最终原生 **1319 passed／0 failed／49 ignored**，完整 TypeScript、Cloud 路由契约及生产 Vite 构建通过。六组冻结界面为 asset-multi-menu、text-file-drop、local-chat、local-chat-dsh、h3-prompt-optimization、workflow-group-current-input。首轮发现旧 H3 schema 断言缺 0.98 档位，已同步新模式并重跑；菜单初始焦点／冷启动导航已修订就绪条件；窄屏截图后恢复标准视口。冻结目录缺少被忽略的建卡样本，显式从本轮原生测试导出合成夹具（1 项通过）后聊天回归通过，未借用旧样本；失败日志保留 initial-* 和 debug-local-chat.log。额外 canvas-workflow 逻辑组 32/33，其历史 Agent 文本筛选断言与既有“所有连接输入参与”语义不符，该单项未计通过，也不宣称全库回归通过。

**2241** 个冻结输入匹配 Git，**80** 个资源、扩展 **0.5.2** 与独立副本、x64、默认简体中文／可选 English、升级保留登录钩子、原公钥签名和篡改拒绝、原生媒体／等待工具、生产 bundle 及 Skill 正文未入包检查通过。安装包 **108368320 字节**，SHA-256 **9dabdae83ab57865cdebdf7a35d2abbd1dee7178f241ce759c0b641b75cc16b4**。CDN 完整回读、Range 206 与下载包原公钥验签后切公开入口。冻结后未遗漏新桌面改动，code-reader 等并行修改不随包。未安装／重启用户应用、改写用户库、创建真实支付或调用付费模型；Mac、真实旧版升级与自然生成质量仍按各自环境验收。

官网现役 /opt/bowerbird/website-releases/20261118-windows-26.11.1801，回滚 /opt/bowerbird/website-releases/20261117-windows-26.11.1706。只改 **5** 个 Windows 下载文件，递归保持其余 **90** 文件、Cloud 网关、Nginx、Mac 清单与旧包。候选／现役／公网及本机独立复核通过：三平台清单／签名、no-store、双首页、账号／后台与每轮 14 项 Cloud 路径。支付开关只读确认正式公开购买保持。SQLite **0059**。

本机证据 .tmp/release-windows-26.11.1801/，VPS /tmp/bowerbird-release-windows-26.11.1801/。官网 rollback.sh 恢复 1706；Worker 回滚 python3 /tmp/bowerbird-release-windows-26.11.1801/cloud.py rollback，备份 /opt/bowerbird/deploy-backups/windows-1801-cloud-20261118/，旧镜像标签 bowerbird/generation-worker:rollback-windows-1801-cloud-20261118。Edge 原包在本机 edge-before/chat-proxy/，回退须保留已发桌面协商兼容，不能盲退到不接受新字段的版本。

## Windows 26.11.1706 已公开发布（2026-11-17）

用户确认发布，固定源码 **ff14fda861627c1056402b903a38c2fbf120fe9c** 已存档推送，2026-11-17 21:52:21（北京时间）公网复核通过。应用内更新说明逐字为：**优化文件管理问题，提升使用体验；提高应用稳定性**。本地清单、候选、现役及公网清单均核验此原文，没有追加技术细节或安装语言说明。

实际变更为原件回收即时隐藏、失败／取消未执行项恢复、读取代次抑制旧缓存反弹；已连接目录关联分身核验回收、历史与离线目录分批补查；完整 SHA-256 实现及扫描逐项让行优化、分身删除菜单及部分失败标记。原件已回收但分身待核对的错误不会自动重试原件。

完整类型、Cloud 路由契约、生产构建及 **九组冻结界面**通过，覆盖待删除投影、画布／表格／组图、失败重试和取消、迟到回执、冷／热缓存、重新索引与恢复、原件／分身菜单。旧 canvas-batch-delete-ui 仍以 1705 前的多选菜单行为断言，未计通过，保留失败记录；现行当前项／整组行为由专用回归覆盖。原生 **1316 passed／0 failed／49 ignored**，包括身份／路径／内容校验、分身补查、离线和恢复原件保护、文件操作与扫描互让及部分失败语义。冻结后未检测到新的桌面源码差异。

**2237** 个输入逐文件匹配 Git，**80** 个资源、扩展 **0.5.2** 与独立副本、x64、中文默认／English 可选、升级保留登录钩子、原公钥签名／篡改拒绝、原生媒体及等待、生产 bundle 引用和 Skill 正文未入包检查通过。安装包 **108364824 字节**，SHA-256 **4b28bf9a64811495d4054c4825f91af88b8a0ff284788dbc669382d05d1e0e6e**。CDN 完整回读、Range 206 与下载包验签通过后切换公开入口。测试未安装或重启用户应用，未删除用户文件、创建真实支付或调用模型；原生测试使用临时数据／注入回收器，不能替代用户库或 Mac 验收。

官网现役 /opt/bowerbird/website-releases/20261117-windows-26.11.1706，回滚 /opt/bowerbird/website-releases/20261117-windows-26.11.1705。只改 **5** 个 Windows 下载相关文件，其余 **90** 个文件递归保持；Cloud 网关、Nginx 与 Mac 清单保持。候选／现役／公网三平台更新、签名、双首页、旧包、后台、账号及每轮 **14** 项 Cloud 路径通过，本机独立复核通过。支付开关只读复核维持正式公开状态，未更改 Cloud 业务服务。SQLite **0059**。证据本机 .tmp/release-windows-26.11.1706/，VPS /tmp/bowerbird-release-windows-26.11.1706/；rollback.sh 恢复 1705 官网。

## Windows 26.11.1705 已公开发布（2026-11-17）

用户要求检查新增修改后一并发版；已纳入最新项目移动、文件夹菜单和目录导出增量，冻结并推送源码 **dc1b420ecdc8ac8cf2596660d3c396d07eb7c25d**。2026-11-17 19:30:23（北京时间）公网复核通过。补入隐藏入门引导；完善画板当前项/整组的移出画布、移出项目和删除原文件；素材库与画布统一移动到项目/文件夹及导出，支持目录副本和 ZIP；整理图片/视频及 H3 参数；移除 Cloud DSH 技能选择入口；优化微信购买与充值金额提示。安装默认中文，可选 English。

最新完整类型、Cloud 路由契约、生产构建与 **十五组冻结界面**通过，覆盖上下文删除／项目移除／撤销、组图和内容卡、选择入板、视频参数和恢复、H3、DSH 旧技能剥离、支付及隐藏引导；新增五组覆盖多选菜单、画布导出、目录条目移动、连接集合和文件夹一致性。原生 **1309 passed／0 failed／49 ignored**，包含原件导出冲突保护、跨项目／全局移动及事务回退、项目移除保留其他项目和原件等新增断言。测试仅临时数据库／合成文件／模拟 IPC，未安装或重启用户应用、未移动用户原件、未调用真实 GPU 或创建真实支付／模型任务。冻结后未检测到新的桌面源码差异。

**2235** 个输入逐文件匹配固定 Git，**80** 个资源、扩展 **0.5.2** 与 Windows 独立副本、x64、中文默认／English 可选、升级保留登录钩子、原公钥签名和篡改拒绝、媒体工具、六项原生等待和三项生产 bundle 引用检查通过；云端 Skill 正文未打入前端或原生资源。安装包 **108349517 字节**，SHA-256 **d819a3ecaa8d3a92a473b5ee64b7d2e9f850d7dba5041ce4e77d33fa599de174**。CDN 完整回读、Range 206 与下载包原公钥验签通过后切换入口。

官网现役 /opt/bowerbird/website-releases/20261117-windows-26.11.1705，回滚 /opt/bowerbird/website-releases/20261117-windows-26.11.1704。只改 **5** 个 Windows 下载相关文件，其余 **90** 个文件递归保持，Cloud 网关、Nginx 与 Mac 清单核验保持。候选／现役／公网三平台更新及签名、双首页、旧包、后台、账号和每轮 **14** 项 Cloud 路径检查通过，本机独立公网复核通过。支付公开开关维持发布前状态，正式支付关闭 mock、公开购买启用两项摘要已只读复核；本轮未部署 Cloud 业务服务或更改支付开关。SQLite **0059**。证据本机 .tmp/release-windows-26.11.1705/，VPS /tmp/bowerbird-release-windows-26.11.1705/；rollback.sh 恢复 1704 官网。

## Windows 26.11.1704 已公开发布（2026-11-17）

用户确认后冻结并推送源码 **88aca8a9dd94d85a35d698c8788e01913b230ff9**，2026-11-17 16:49:10（北京时间）公网复核通过。优化画板分区随行、缩放框选、工具栏和批量建卡刷新；新增模型收藏和 Seedream 二级菜单；本地 H3 首尾帧交换与断开、图片提示词优化；本机 DSH 仅投递本轮消息；同步云端 H3 视频提示词规则。安装默认中文，可选 English。

冻结源码上的九组界面（工具栏、框选、刷新合并、分区生成图、模型菜单、H3 模式、H3 优化、工作流就绪、Agent 新对话）和创作框图片部分专项、完整 TypeScript／Cloud 路由契约／生产构建通过；1301 项原生通过、0 失败、49 项跳过。图片专项由冻结的 composer-glass 脚本截取至图片部分验证；旧全量脚本的后半段仍引用已退役视频／Agent 控件，未计为通过。Worker 十项文本逻辑在存档前通过；服务器加载另独立验证。构建期间新增的入门引导修改（App／OnboardingTour／SettingsDialog／featureFlags／onboardingStore）晚于本轮冻结，未纳入此包，工作区保持供下次发布。隔离数据、模拟 IPC 与原生测试均未安装或重启用户应用，也未调用真实 GPU／付费模型。

2232 个输入逐文件匹配固定 Git，80 个资源、扩展 0.5.2 与 Windows 独立副本、x64、中文默认／English 可选、升级保留登录钩子、原公钥签名／篡改拒绝、媒体工具、六项原生等待与三项生产 bundle 引用检查通过。新旧 H3 和文本 Skill 正文未进入生产前端或原生资源的检查通过。安装包 **108342473 字节**，SHA-256 **2c057194928f05786f19ba31ff168442ce73b69cfe9f1ae05a2b12d78c1bdb32**，CDN 全量回读、Range 206 和下载包验签通过。

云端 2026-11-17 16:30:41 原子替换唯一 H3 视频 Skill，SHA-256 **f425a2956213474af7ace655f552958ffce59604f117aef76fbf0cff81b5c33c**；更新前备份 /opt/bowerbird/deploy-backups/h3-video-20261117-1704/SKILL.md。现役容器三模式加载、旧快照有效、图片 Skill／loader 保持验证通过，未重建或重启 Worker。首次部署尝试因工作区 CRLF 与 Git LF 哈希不同在写入前停止，确认仅行尾差异后部署固定提交原件；没有扩大部署范围。真实优化文本质量另验。[H3 专项](COMFYUI-LOCAL-VIDEO.md)。

官网现役 /opt/bowerbird/website-releases/20261117-windows-26.11.1704，回滚 /opt/bowerbird/website-releases/20261117-windows-26.11.1703。只改 5 个 Windows 下载相关文件，其余 90 个文件通过递归保持核验，Cloud 网关、Nginx 及 Mac 更新保持。候选／现役／公网三平台清单与签名、双首页、旧包、后台、账号及每轮 14 项 Cloud 路径检查通过，本机独立公网复核通过。证据本机 .tmp/release-windows-26.11.1704/，VPS /tmp/bowerbird-release-windows-26.11.1704/。rollback.sh 恢复 1703 官网；云端 cloud-update.py rollback 恢复旧规则。扩展 0.5.2、SQLite 0059。

## Windows 26.11.1703 已公开发布（2026-11-17）

用户确认后冻结并推送源码 **a8c110fbb2c20ba8ad47786676d547c0e5e2fdd0**，2026-11-17 14:11:09（北京时间）公网复核通过。设置界面整理，更新入口移到系统设置并显示当前资料路径；统一自有订阅展示，新增 DeepSeek 退出登录；后台每五分钟检查更新，并在恢复焦点或联网时按间隔检查；入库自动分析仅使用本地；修正通知与探索焦点行为。安装界面默认中文，可选 English。

冻结源码上的八组界面（设置、DSH 账号、更新卡、侧栏更新、账号计费、通知、探索通知、编辑坞禁用提示）、完整 TypeScript、Cloud 路由契约及生产构建通过。编辑坞提示首次在清空输入后出现异步状态竞争，补等待按钮更新后冻结复验通过。新编译原生测试 **1301 passed／0 failed／49 ignored**；测试在隔离 APPDATA 中运行，没有安装或重启用户应用，也没有执行真实账号退出或付费模型任务。正式包的六项原生等待检查、媒体工具检查、三项生产 bundle 引用检查通过。

**2230** 个冻结输入逐文件匹配 Git，**80** 个资源、扩展 **0.5.2** 与 Windows 独立副本一致、x64、首次安装默认简体中文／English 可选、升级保留登录钩子、原公钥签名／篡改拒绝验证通过。安装包 Bowerbird_26.11.1703_x64-setup.exe 为 **108340537 字节**，SHA-256 **4f95810a56b15e4817a0228222a05965db695dd629e3af85ca56bc8feaf4c282**。CDN 全量下载、Range 206 与下载包原公钥验签通过后切换入口；保留旧包。

官网现役 /opt/bowerbird/website-releases/20261117-windows-26.11.1703，回滚 /opt/bowerbird/website-releases/20261117-windows-26.11.1702。只改 Windows 下载相关 **5** 文件，**90** 个其他文件通过递归保持核验，Cloud 网关、Nginx 及 Mac 清单保持。候选／现役／公网三平台清单与签名、双首页、旧包、后台、账号及每轮 **14** 项 Cloud 路径检查通过，本机再次公网复核通过。SQLite **0059**。证据本机 .tmp/release-windows-26.11.1703/，VPS /tmp/bowerbird-release-windows-26.11.1703/；rollback.sh 恢复 1702 官网。

## Windows 26.11.1702 已公开发布（2026-11-17）

2026-11-17 11:07:05（北京时间）本机公网复核通过。冻结源码 **f6124a8a** 已存档推送，发布运行中的触发器控制线连接／断开与次数调整、同一触发器启动不同目标、采集图片直接进入当前项目画板，以及探索与通知浮层焦点修复。运行中的数据依赖继续受保护；断开控制线后已启动的任务继续执行。图片采集重复回执保留同素材可见卡片及原位置。

完整 TypeScript／Vite、冻结全量原生 **1301 passed／49 ignored**、冻结目录四组桌面专项通过，覆盖手动触发、完成监听、触发计次／并行、通知不打断探索。扩展 **21** 项逻辑与隔离 Chromium 采集回归通过。旧手动触发测试更新了默认模式、统一菜单及有效测试权益夹具，完整流程复验通过，初始失败日志保留。原生回归含新增的并发目标校验及图片重复入画板测试。均使用临时数据或模拟 IPC，没有触碰用户素材库或调用真实模型。

**2230** 个冻结输入匹配 Git，**80** 个资源、x64、安装器首次默认简体中文／English 可选、更新保留登录钩子、原公钥验签／篡改拒绝、包内原生媒体／等待与生产 bundle 检查通过。扩展版本升为 **0.5.2**，包内 manifest 和 Windows/extension 独立副本逐件核对一致。现有浏览器加载的扩展更新文件后需重新加载并刷新采集网页。

安装包 Bowerbird_26.11.1702_x64-setup.exe 为 **108348679 字节**，SHA-256 **b1629049c3f01aab0c19268388a2b841d495ddcfa5b80597d0ec5483aa2ec727**。CDN 完整下载、Range 206 和下载包原公钥验签通过后切换公开入口。候选／现役／公网三平台清单、签名、双首页、旧包、后台、账号以及每轮 14 项 Cloud 路径检查通过。

官网现役 /opt/bowerbird/website-releases/20261117-windows-26.11.1702，回滚 /opt/bowerbird/website-releases/20261117-windows-26.11.1701。只改 Windows 下载相关 **5** 文件，**90** 个其他文件通过保持核验。SQLite **0059**。本轮未执行用户应用安装／重启或真实浏览器站点采集，真实站点仍按扩展专项验收。证据本机 .tmp/release-windows-26.11.1702/，VPS /tmp/bowerbird-release-windows-26.11.1702/，rollback.sh 恢复 1701 官网。

## Windows 26.11.1701 已公开发布（2026-11-17）

2026-11-17 09:39:12（北京时间）本机公网复核通过。冻结源码 **44f6e491** 已推送，补齐 1601 冻结之后的全部本批画板性能修改。包含 CanvasImage、CanvasMediaHover、CanvasWorkflowLayer、CanvasWorkspace、IndustrialCanvas.css、canvasDragPreview，以及必要的 canvasPaintWindow 辅助实现。打包后核对这批画板源码与当前工作区一致。配套存档性能夹具、WebView2 宿主和四份前后对照数据。

完整 TypeScript／生产 Vite、实际冻结目录的交互性能、生成结果接线和排列三组回归通过。覆盖悬停、框选、连续相机运动、拖动连线与避让、取消／保存、重载与结果引用。排列专项首轮因隔离目录未提供默认 playwright 包失败，指定已有测试模块后通过，原始与重跑记录保留。性能对照使用合成数据与模拟 IPC，不作为真实重媒体原生输入延迟的证明。

原生后端源码、SQL 与原生依赖经 Git 比较一致，仅包版本从 1601 改为 1701。本次复用 1601 冻结全量 **1299 passed／49 ignored**，记录于 native-evidence.json，没有把旧结果冒充 1701 重跑。1701 实际包内程序的媒体、等待、生产 bundle、版本和资源另行核验通过。没有操作用户真实资料库或安装／重启用户应用。

**2229** 个冻结输入逐文件匹配 Git，**80** 个资源、x64、安装器首次默认简体中文／English 可选、更新保留登录钩子、原公钥验签／篡改拒绝、CDN 完整下载与 Range 206 通过。安装包 Bowerbird_26.11.1701_x64-setup.exe 为 **108342386 字节**，SHA-256 **ffa603b2d590f19efb6ac0537efbd77127653f97e8600ba7643d55d3399325c9**。

官网现役 /opt/bowerbird/website-releases/20261117-windows-26.11.1701，回滚 /opt/bowerbird/website-releases/20261116-windows-26.11.1601。只改 Windows 下载相关 **5** 文件，**90** 个其他文件核验保持。候选／现役／公网三平台清单、签名、双首页、旧包、后台、账号及每轮 14 项 Cloud 路径核验通过。证据在 .tmp/release-windows-26.11.1701/，VPS /tmp/bowerbird-release-windows-26.11.1701/，rollback.sh 恢复 1601 官网。

## Windows 26.11.1601 已公开发布（2026-11-17）

2026-11-17 09:20:51（北京时间）本机公网复核通过。沿用用户 11 月 16 日确认的版本号，冻结源码 **32239f02** 已存档推送，包含 871ea72a 的桌面增量及两份测试夹具修正。远端修复历史已合并，发布输入核对一致。主要发布本机 DSH 自动配置／授权／Skill／建卡兼容、本地 MiniMax-H3-Image 与即梦网页图片生成、画板拖线建卡与下游结果、视频模型切换、失败组图展示、通知清除／分区颜色／文档输出和目录／对话刷新。SQLite **0059**、扩展 **0.5.1**，安装器首次默认简体中文，可选 English。

TypeScript／Vite、冻结原生 **1299 passed／49 ignored**、九组冻结界面、**63** 项当前逻辑和 **38** 项官网回归通过。修复 scopedPoint 引用了未定义变量，端点归属使用当前节点 ID。迁移测试改在旧版本结构中直接写历史回执，并核验迁移后卡片回执不变。H3 测试明确核验跨类型 provider 提示被丢弃，实际 provider 保持 comfy-video，非法参数仍原子拒绝。原始失败与复验日志均保留。另运行的旧 canvas-workflow-agent 专项使用历史路径／无有效权益夹具，在当前权益检查处失败，未记通过；当前路径由统一对话同步、store、原生和 DSH／工作流界面覆盖。

**2227** 个冻结输入匹配 Git，**80** 个资源、x64、中文默认／English 选择、更新保留登录钩子、原公钥验签与篡改拒绝、包内媒体／原生等待和生产 bundle 检查通过。独立原生测试副本补 Common Controls v6 清单并在隔离 APPDATA 准备同次编译的 CLI 启动器；正式程序仍沿原启动流程释放这些文件。未执行用户应用安装或真实付费任务；H3 任意输入质量、完整本机自动安装与用户资料库升级仍按对应专项实机验收。

安装包 Bowerbird_26.11.1601_x64-setup.exe 为 **108344232 字节**，SHA-256 **e30cc4162e0ba5f893b20e74be2cf74f6e06d18a9d4c290849134d7998ca4b22**。CDN 完整回读、Range 206、下载包验签通过后切更新。候选／现役／公网三平台清单、签名、双首页、旧包、后台、账号和各 14 项 Cloud 路径检查通过。

现役 /opt/bowerbird/website-releases/20261116-windows-26.11.1601，回滚 /opt/bowerbird/website-releases/20261114-windows-26.11.1401。只切 Windows 下载相关 **5** 个文件，**90** 个其他文件通过保持核验。Cloud 已有部署沿专项记录，本轮没有重新执行迁移或启价。证据本机 .tmp/release-windows-26.11.1601/，VPS /tmp/bowerbird-release-windows-26.11.1601/，rollback.sh 恢复此前官网。后续工作区性能等改动未进入冻结包，路径见 result.json 的 parallelWorkspaceEditsExcluded。

## Windows 26.11.1401 已公开发布（2026-11-14）

北京时间 00:30:47 本机复核官网与更新通道通过。冻结提交 6e71c6b4，包含 1301 功能、Seedream 5.5 默认模型、画板接线与参考预览优化、音轨排序。安装器首次默认简体中文，可选 English。1278 项原生回归通过、43 项跳过，5 组界面专项通过。包内资源、原公钥签名、篡改拒绝、CDN 全量下载与 Range 206 通过。安装包 108169787 字节，SHA-256 为 46f686401976024c2ef4cd181f54562972706645cee3a241955c292a61a5823a。

官网仅变更 5 个下载相关文件，90 个其他文件保持。现役 20261114-windows-26.11.1401，可回滚至 20261113-pricing-and-offers。首次本机账号探针返回 502，完整重试通过。证据在 .tmp/release-windows-26.11.1401/。

## Windows 26.11.1102 实机验收通过，可放行（未公开）

1101 的实机反馈定位在素材库「建立连接」：索引库在电脑上，拔盘不会自动提示，原盘接回后连接仍在、素材区为空。1102 针对这两个问题修订，沿用 SQLite 0058 和浏览器扩展 0.4.0。2026-11-13 用户确认外接盘恢复、新装及旧版自动升级两组剩余验收均通过，解除这两项发布阻塞。Windows 1102 可放行。公开渠道切换与公网回读另按实际执行记录。[验收确认与制品回执](../project_logs/2026-11-11-release-readiness.md)。

## Windows 26.11.1101 定向验收候选（未公开）

从公开源码 b5302da2 单独冻结至 72586279 并完成 x64 NSIS 打包、原 updater 公钥验签及同提交原生回归。Windows 全量公开、实际自动升级与恢复演练按[本轮放行记录](../project_logs/2026-11-11-release-readiness.md)逐项验收。此版本尚未替换官网或公开更新清单。

## Windows 26.11.1001 已发布（2026-11-10）

2026-11-10 18:36:44（北京时间）本机公网复核通过。源码 **b5302da2**（全量存档 e94bf9f7，加身份恢复修复）已推送并冻结。发布本机角色声音、强化复刻与逐镜分析、胶片时间轴／精细裁剪／音轨提取、DOCX 编辑及 XLSX/CSV 内容卡片、统一 Agent 对话与文本容量、紧凑产物布局、素材库导航、创作框和标注覆盖原图。SQLite **0056**，插件 **0.3.1**；Mac ARM 801／Intel 1501 保持。

TypeScript／Vite、Cloud 路由门禁 2 项、冻结源码 Rust **1207 passed／41 ignored**、冻结界面 **23 组**、前端逻辑 **179 项**、官网 **36 项**通过。首次冻结回归发现 0056 索引改变同路径别名查询顺序，造成恢复时选择错误身份；仅提取已有身份优先与注册顺序排序修复，原失败用例、新增身份回归和完整原生复验通过。旧独立 Agent Runner 的两份测试仍使用已撤销的新建提交路径，未记为通过；新路径由统一对话同步、store 和原生回归覆盖。界面测试已适配留白、导出菜单、缓存和范围子菜单；隔离目录补齐 FFmpeg 后视频回归通过，原始失败及复验日志均保留。

**2104** 个冻结输入匹配 Git，**76** 个资源（含 LocalSend 许可证）、x64、中文／English 安装语言选择、更新保留登录钩子、原公钥验签与篡改拒绝、包内原生媒体／等待和生产 bundle 检查通过。没有安装／重启用户应用、操作真实用户资料库或调用付费模型；角色声音需要本机 VoxCPM2／NVIDIA CUDA 环境，任意音色质量、真实全链复刻、用户库原生升级和 Mac 仍需各自验收。

安装包 `Bowerbird_26.11.1001_x64-setup.exe`：**107903415 bytes**，SHA-256 `cb5b04bd876a55a31a7fe889c98317d7bbc13c2992b90a57a4410c488fdfdb7e`。TOS／CDN 完整回读、Range 206、CDN 原公钥验签通过后才切更新。候选／现役／公网三平台清单、签名、双首页、后台、旧包和账号／Cloud 路径通过，各含 Cloud 14 项拒绝路径核验。

Cloud：此前“豆包分析参数待部署”经本次线上读回纠正——understand-proxy **v43** 与运行中 Worker **a18a32e25663…** 已包含相同参数实现，3 份 Edge／5 份容器文件匹配，**14 项**断网镜像契约通过；本轮未重复部署、迁移或改价。客户端和现役网关契约／实现仅 CRLF/LF 不同，内容一致。

现役 `/opt/bowerbird/website-releases/20261110-windows-26.11.1001`，回滚 `/opt/bowerbird/website-releases/20261109-agent-chat-unification`。仅改 Windows 下载和更新相关 **5 个文件**，另外 **83 个文件**、现有 Cloud 网关、Nginx、Mac 清单、原签名与旧包保持；回滚不得撤掉现役 Agent 对话和容量网关，不自动降级客户端或回退账本。

证据：本机 `.tmp/release-windows-26.11.1001/`、VPS `/tmp/bowerbird-release-windows-26.11.1001/`；`rollback.sh` 可恢复此前网站。构建期间后续目录读取／预览／缓存等工作区增量没有纳入本版，具体路径见 `result.json.parallelWorkspaceEditsExcluded`，不能将当前工作区等同于此安装包。

## Windows 26.11.602 已发布（2026-11-06）

2026-11-06 19:25:05（北京时间）本机公网复核通过。源码 **4b3c4b92** 已推送并冻结；仅发布 Cloud 六类控制接口、Agent 签名文件与 OCR 原单查询的统一网关、原请求身份落盘、Agent 创建丢响应后的只读恢复和诊断／构建门禁。并行中的素材库改动未纳入；SQLite **0053**、插件 **0.3.1**、Mac ARM 801／Intel 1501 与业务开关保持。

TypeScript／Vite、冻结源码 Rust 1149 passed／34 ignored、Cloud 路由构建门禁 2 项、官网 35 项与 Edge 恢复 3 项通过；2002 个冻结输入匹配 Git，76 个资源、x64／双语安装器／更新登录保留钩子、原公钥验签与篡改拒绝、包内原生媒体／等待及生产 bundle 检查通过。 实机安装／故障电脑升级及真实 H3 优化质量尚未验收，没有重提原任务或调用付费模型。

安装包 `Bowerbird_26.11.602_x64-setup.exe`：**107520406 bytes**，SHA-256 `74b9fcf05f5daafb5d2ab1766e41389ef59bb8589158699ca02ff670e5b94f4b`。TOS／CDN 完整回读、Range 206、CDN 包原公钥验签后才切更新。候选／现役／公网清单、签名、双首页、旧包、后台和账号入口通过，各加验 Cloud 14 项拒绝路径。

现役 `/opt/bowerbird/website-releases/20261106-windows-26.11.602`，回滚 `/opt/bowerbird/website-releases/20261106-cloud-routing`；只改 Windows 下载相关 5 个文件，83 个其他文件保持，新增 Cloud 路由及网关、Nginx、Mac 清单和旧包保留。回滚不得撤销 602 已使用的网关路由；Edge 仍为 `agent-run` v54，原任务／账本不回退。

证据：本机 `.tmp/release-windows-26.11.602/`、`.tmp/cloud-routing-20261106/`，VPS `/tmp/bowerbird-release-windows-26.11.602/`；`rollback.sh` 恢复 601 下载入口并保留新网关。通信契约见 [Cloud 通信](CLOUD-TRANSPORT.md)。

## Windows 26.11.601 已发布（2026-11-06）

2026-11-06 14:05:58（北京时间）本机公网复核通过。源码 **4ae78ee6** 已与文档同次存档推送后冻结构建，发布素材库四级视图与投影控件、项目范围记忆、文本完整编辑／最近文档／本地自动保存、Codex 模型与推理选择、本机及应用托管 DSH 接入、快传原件发送、探索视频采集入口、同会话生成组图、连线与文本聚焦修复及 H3 独立提示词优化。SQLite **0053**，插件 **0.3.1**；Cloud 音频参考 0079／Edge／Worker／网关未部署，桌面在创建音频任务前检测服务端能力并拒绝不支持的请求；DeepSeek Cloud 未启用。Mac 保持 ARM 801／Intel 1501，现有视频及赠币服务和 Mock 支付保持。

TypeScript／Vite、Rust 1145 passed／34 ignored、18 组桌面专项、154 项前端测试及 30 项官网回归通过；1996 个冻结输入与 Git 核对、76 个资源（含 LocalSend 许可证与修改说明）、x64／双语安装器／更新登录保留钩子、原公钥验签及篡改拒绝、包内原生媒体／等待和生产 bundle 检查通过。Rust 测试仅向独立测试 EXE 副本嵌入 Common Controls v6 清单，正式构建未修改。未替用户安装／重启应用、迁移真实素材库或调用付费模型；用户库原生升级、真手机端到端、真实站点采集和 Mac 原生仍需各自验收。

安装包 `Bowerbird_26.11.601_x64-setup.exe`：**107520776 bytes**，SHA-256 `7ceff64504c8ab5939e2b4ca7237fbfe9bd9fd8ce1bb13eb1e571dacf62be514`。TOS／CDN 完整回读、Range 206、CDN 包原公钥验签通过后才切更新。候选／现役／公网三平台清单、签名、双首页下载、旧包、后台及账号／Cloud 网关拒绝边界通过。

现役 `/opt/bowerbird/website-releases/20261106-windows-26.11.601`，回滚 `/opt/bowerbird/website-releases/20261105-windows-26.11.502`；只改 Windows 下载与清单相关 5 个文件，82 个其他文件保持，后台、账号／Cloud 代理、Nginx、Mac 清单及旧包保留。

证据：本机 `.tmp/release-windows-26.11.601/`，VPS `/tmp/bowerbird-release-windows-26.11.601/`；`rollback.sh` 恢复 502 官网，不自动降级客户端或回退账本。

## Windows 26.11.502 已发布（2026-11-05）

2026-11-05 20:17:32（北京时间）本机公网复核通过。源码 **3f545a13** 已与文档同次存档推送后冻结构建，发布本机 Codex 对话内 HyperFrames 视频制作、预览、渲染与成片播放，续聊复用成功工程，旧对话工具升级及停止／中断保护；素材库生成任务提示所属项目并支持点击跳转。SQLite **0052**，插件 **0.3.1**；Cloud 音频参考 0079／Edge／Worker／网关未部署，桌面在创建音频任务前检测服务端能力并拒绝不支持的请求；DeepSeek Cloud 未启用。Mac 保持 ARM 801／Intel 1501，现有视频及赠币服务和 Mock 支付保持。

TypeScript／Vite、Rust 1115 passed／33 ignored、6 组桌面专项、94 项前端测试及 30 项官网回归通过；1723 个冻结输入与 Git 核对、76 个资源（含 LocalSend 许可证与修改说明）、x64／双语安装器／更新登录保留钩子、原公钥验签及篡改拒绝、包内原生媒体／等待和生产 bundle 检查通过。Rust 测试仅向独立测试 EXE 副本嵌入 Common Controls v6 清单，正式构建未修改。未替用户安装／重启应用、迁移真实素材库或调用付费模型；用户库原生升级、真手机端到端、真实站点采集和 Mac 原生仍需各自验收。

安装包 `Bowerbird_26.11.502_x64-setup.exe`：**87380290 bytes**，SHA-256 `f2ad357db8704d48993aa9c47ec3eb7312ad5880947dd08c87aff83b367ca839`。TOS／CDN 完整回读、Range 206、CDN 包原公钥验签通过后才切更新。候选／现役／公网三平台清单、签名、双首页下载、旧包、后台及账号／Cloud 网关拒绝边界通过。

现役 `/opt/bowerbird/website-releases/20261105-windows-26.11.502`，回滚 `/opt/bowerbird/website-releases/20261105-windows-26.11.501`；只改 Windows 下载与清单相关 5 个文件，82 个其他文件保持，后台、账号／Cloud 代理、Nginx、Mac 清单及旧包保留。

证据：本机 `.tmp/release-windows-26.11.502/`，VPS `/tmp/bowerbird-release-windows-26.11.502/`；`rollback.sh` 恢复 501 官网，不自动降级客户端或回退账本。

## Windows 26.11.501 已发布（2026-11-05）

2026-11-05 12:25:34（北京时间）本机公网复核通过。源码 **7b9d8626** 已与文档同次存档推送后冻结构建，发布投影 HUD 创作框与图片预览续聊、段落 Agent／Markdown 快捷编辑与两行文档预览、共用截图标注、Pinterest／小红书采集修复、失效原件清理与标签拖放、统一加号连线和四种工作流触发模式、本机 H3 三模式及 Codex HyperFrames 视频 Skill／独立 Studio。SQLite **0052**，插件 **0.3.1**；Cloud 音频参考 0079／Edge／Worker／网关未部署，桌面在创建音频任务前检测服务端能力并拒绝不支持的请求；DeepSeek Cloud 未启用。Mac 保持 ARM 801／Intel 1501，现有视频及赠币服务和 Mock 支付保持。

TypeScript／Vite、Rust 1112 passed／32 ignored、20 组桌面专项、94 项前端测试及 30 项官网回归通过；1719 个冻结输入与 Git 核对、76 个资源（含 LocalSend 许可证与修改说明）、x64／双语安装器／更新登录保留钩子、原公钥验签及篡改拒绝、包内原生媒体／等待和生产 bundle 检查通过。Rust 测试仅向独立测试 EXE 副本嵌入 Common Controls v6 清单，正式构建未修改。未替用户安装／重启应用、迁移真实素材库或调用付费模型；用户库原生升级、真手机端到端、真实站点采集和 Mac 原生仍需各自验收。

安装包 `Bowerbird_26.11.501_x64-setup.exe`：**87366978 bytes**，SHA-256 `6b1dc56d83ad418c013d4a972214e43dc8e50fdabf2aee088a559960eb432d47`。TOS／CDN 完整回读、Range 206、CDN 包原公钥验签通过后才切更新。候选／现役／公网三平台清单、签名、双首页下载、旧包、后台及账号／Cloud 网关拒绝边界通过。

现役 `/opt/bowerbird/website-releases/20261105-windows-26.11.501`，回滚 `/opt/bowerbird/website-releases/20261103-windows-26.11.301`；只改 Windows 下载与清单相关 5 个文件，82 个其他文件保持，后台、账号／Cloud 代理、Nginx、Mac 清单及旧包保留。

证据：本机 `.tmp/release-windows-26.11.501/`，VPS `/tmp/bowerbird-release-windows-26.11.501/`；`rollback.sh` 恢复 301 官网，不自动降级客户端或回退账本。

## Windows 26.11.301 已发布（2026-11-03）

2026-11-03 10:43:55（北京时间）本机公网复核通过。源码 **510e0cdd** 已与文档同次存档推送后冻结构建，发布LocalSend 局域网快传、素材库直接创作、Plate 放大文本工作区与画板文档卡、创作框 HUD 标签／开放框体／收起贴底、独立图片会话预览、任务铃铛与悬浮滚动条、探索视频流采集及历史、集合改名／断联删除、积分明细、视频自动模式及自有 CLI 音频参考、新建项目卡片。SQLite **0050**，插件 **0.3.1**；Cloud 音频参考 0079／Edge／Worker／网关未部署，桌面在创建音频任务前检测服务端能力并拒绝不支持的请求；DeepSeek Cloud 未启用。Mac 保持 ARM 801／Intel 1501，现有视频及赠币服务和 Mock 支付保持。

TypeScript／Vite、Rust 1047 passed／29 ignored、23 组桌面专项、72 项前端测试及 29 项官网回归通过；1600 个冻结输入与 Git 核对、76 个资源（含 LocalSend 许可证与修改说明）、x64／双语安装器／更新登录保留钩子、原公钥验签及篡改拒绝、包内原生媒体／等待和生产 bundle 检查通过。Rust 测试仅向独立测试 EXE 副本嵌入 Common Controls v6 清单，正式构建未修改。未替用户安装／重启应用、迁移真实素材库或调用付费模型；用户库原生升级、真手机端到端、真实站点采集和 Mac 原生仍需各自验收。

安装包 `Bowerbird_26.11.301_x64-setup.exe`：**87237827 bytes**，SHA-256 `a7668088080d5e35e043d1f0a90aab927cfdc87fe82ac88f1477d4a3f8d132b4`。TOS／CDN 完整回读、Range 206、CDN 包原公钥验签通过后才切更新。候选／现役／公网三平台清单、签名、双首页下载、旧包、后台及账号／Cloud 网关拒绝边界通过。

现役 `/opt/bowerbird/website-releases/20261103-windows-26.11.301`，回滚 `/opt/bowerbird/website-releases/20261102-windows-26.11.202`；只改 Windows 下载与清单相关 5 个文件，82 个其他文件保持，后台、账号／Cloud 代理、Nginx、Mac 清单及旧包保留。

证据：本机 `.tmp/release-windows-26.11.301/`，VPS `/tmp/bowerbird-release-windows-26.11.301/`；`rollback.sh` 恢复 202 官网，不自动降级客户端或回退账本。

构建期间的后续 HUD 样式及关闭控件改动已另行提交为 `71604393` 并随源码推送，未进入此包。安装包的 1600 个冻结输入逐文件匹配 `510e0cdd`；不能把当前 dev 的后续提交视为本版产物。

## Windows 26.11.202 已发布（2026-11-02）

2026-11-02 19:18:08（北京时间）本机公网复核通过。源码 **50dfa646** 已与文档同次存档推送后冻结构建，完整发布工业主题与素材库／项目平级导航、连接式素材库与真实目录集合／分身／原件回收、文本 Plate 编辑与音频试听、统一视频播放／采集、截图历史与共用标注、跨应用拖出与 Pinterest 搜图、画布性能／建卡／文字编辑定位，保留 201 的注册／Pro 赠币展示及回执。SQLite **0050**，插件 **0.3.1**；DeepSeek Cloud 不部署不开启，Mac 保持 ARM 801／Intel 1501。现有 Cloud 视频及赠币服务开关不变，真实支付仍 Mock。

TypeScript／Vite、Rust 967 passed／28 ignored、12 组桌面 Chromium 和官网网关回归通过；1366 个冻结输入与 Git 核对、74 个资源、x64／双语安装器／更新保留登录钩子、原公钥验签及篡改拒绝、包内原生媒体／等待和生产 bundle 检查通过。未替用户安装／重启应用或迁移真实素材库；用户库原生升级、跨应用／跨 WebView 真机体验、Mac 和真实模型质量仍待各自实机验收。

安装包 `Bowerbird_26.11.202_x64-setup.exe`：**86336574 bytes**，SHA-256 `81ac0c3fd3d5b56e8b5157474b0c6ca52d529fec3c53481fed10a83d61f4c2f1`。TOS／CDN 完整回读、Range 206、CDN 包原公钥验签后才切换更新。候选／现役／公网三平台清单、签名、双首页下载、旧包、后台及账号／Cloud 网关拒绝边界通过。

现役 `/opt/bowerbird/website-releases/20261102-windows-26.11.202`，回滚 `/opt/bowerbird/website-releases/20261102-bcoin-gifts-windows-26.11.201`；只改 Windows 下载与清单相关 5 个文件，82 个其他文件保持，赠币后台、账号／Cloud 代理、Nginx、Mac 清单及旧包保留。本轮没有部署迁移、Edge 或 Worker，没有创建真实模型任务。

证据：本机 `.tmp/release-windows-26.11.202/`，VPS `/tmp/bowerbird-release-windows-26.11.202/`；`rollback.sh` 恢复 201 官网，不自动降级客户端或回退账本。

## Windows 26.11.201 已发布（2026-11-02）

北京时间 **09:36:15** 完成公网验收。基于公开 26.10.2801 的 **`be4a3f11427034dbe1af1d7a4f01f27935965430`** 冻结构建，只叠加 6 个赠币产品文件、3 个版本文件及 5 个测试／夹具：Plan 显示新注册 200、新订阅／续费每订阅月 800、年付 12 次及到账后 30 天有效；赠送积分分类、即时／未来兑换回执及 Rust 兼容字段同步。**SQLite 保持 0047**，没有夹带当前 dev 的工业主题、连接式素材库、DeepSeek Cloud 等后续增量。Mac ARM 26.10.801／Intel 26.10.1501 保持。

1064 个冻结输入逐一与实际 Git blob／目标补丁核对，14 个目标文件变化，1050 个保持；精确补丁重放后哈希一致。冻结副本补回基线 Comfy manifest 后，Rust 权益 12 项、前端单元 4 项、账号／兑换／设置 3 组 Chromium、完整 TypeScript／Vite 与签名构建通过。首次缺失测试输入的失败日志保留，不计为通过。包内 70 个资源、PE x64／版本、NSIS 中文／English 与 UPDATE 保留登录钩子、原官网网关、新回执字段、正式 bundle 文案通过；独立复核再次验证原公钥签名及篡改拒绝。未执行安装器或生产应用。

安装包 **`Bowerbird_26.11.201_x64-setup.exe`**：**84,934,286 bytes**；SHA-256 **`6d4cd50dba44c6bf4143e3d24e3d16ab51c8cdf1a05e380776d9076f14f30fa0`**。先发布到 TOS／CDN 不可变路径并核对完整下载哈希、Range 206、签名文件及 CDN 包原公钥验签，再切 Windows 更新清单和双首页下载。候选／现役／公网三平台清单、签名、下载配置、旧包、后台、账号与 Cloud 网关鉴权拒绝均通过。

现役官网 **`/opt/bowerbird/website-releases/20261102-bcoin-gifts-windows-26.11.201`**，回滚 **`/opt/bowerbird/website-releases/20261102-bcoin-gifts-admin`**；实际更新 Windows 下载涉及的 5 个文件，后台保持本日已验证内容，80 个其他文件保留原 inode／哈希。环境配置仅改 Windows 下载 URL，账号／Cloud 代理、Nginx、Mac 和旧包保持。回滚脚本为 VPS `/tmp/bowerbird-bcoin-gifts-20261102/rollback-windows.sh`，保留新赠币后台并恢复 2801 更新清单，不自动降级已安装客户端，也不回退赠币账本。

构建与范围证据在 `.tmp/bcoin-gifts-desktop-20261102/`（`source-manifest.json`、`release.patch`／`release-readable.patch`、`input-hashes.json`、`package-verification.json`、`evidence/independent-*-review.json`）；发布证据在 `.tmp/bcoin-gifts-rollout-20261102/`（CDN／签名核对、`site-prepared.json`、候选／现役／公网报告）。这是基线加精确补丁的隔离发布，不声称整个当前工作区都已上线；正式工作区版本文件保持原样，后续发版必须高于 26.11.201。

Cloud 0078／两个接口／后台／真实 Cron 已配套上线，23 项真实隔离赠币检查通过，见 [Cloud 部署](../apps/cloud/DEPLOY.md#2026-11-02-注册及-pro-月度赠币已上线)。真实微信支付仍未开放。用户需要升级 Windows 包才能获得新固定文案；未替用户安装／重启、迁移真实素材库，旧客户端原生升级与 Mac 新界面仍需各自验收。

## Windows 26.10.2801 已发布（2026-10-28）

2026-10-28 15:29:20（北京时间）完成公网验收。源码 **be4a3f11** 已存档推送 dev 后冻结构建，包含素材库分栏／Tactical 样式与多选、浏览器插件 0.2.0 与采集、连续瀑布流、本机图文对话／历史及受控建卡、常用素材／手动固定、HEIC／HEIF 导入、按区域拖放／粘贴、账号展示与微信回跳，以及 Cloud 生成／签名文件官网网关的 10054 修复。SQLite **0047**；独立复刻 Demo／只读 MCP 仅源码存档，不打入桌面包。Mac ARM 801／Intel 1501 保持，未部署 Edge／Worker、启用 Cloud 视频／价格或真实支付。

完整 TypeScript／Vite、Rust **762 passed / 26 ignored**、五组桌面 Chromium、27 项官网网关／更新及微信回跳界面通过。1062 个冻结输入逐一核对 Git 提交，70 个包内资源、x64／版本／NSIS 中文与 English 选择器及登录保留钩子、原 updater 公钥验签和篡改拒绝通过；包内原生等待、生产 bundle 与原生媒体回归通过。 对话测试在模式恢复后等待浏览器光标同步，未修改产品行为；原生升级与真实服务验收仍按下述边界处理。

安装包 `Bowerbird_26.10.2801_x64-setup.exe`：**84936180 bytes**，SHA-256 `9bba56655b3191e23db9dcd4e61a323fa203aacdc0c7f11a0bc36962facb6364`。先完成 TOS／CDN 全量下载哈希、Range 206 与 CDN 包原公钥验签，再切 Windows 更新通道及双首页下载。

现役 `/opt/bowerbird/website-releases/20261028-windows-26.10.2801`；回滚 `/opt/bowerbird/website-releases/20261028-cloud-gateway`。候选复制最新生成网关目录，仅更新 Windows 发布文件和已确认静态页面；48 个其余文件保持，`cloud-proxy.mjs`、账号模块、原配置、后台昵称、Mac 清单、旧包与 Nginx `/api/cloud/` 路由保留。候选／现役／公网完成三平台更新入口、签名、36 个静态文件哈希、账号／生成鉴权拒绝及签名上传下载拒绝检查。未创建真实模型任务。

证据在本机 `.tmp/release-windows-26.10.2801/`，服务器 `/tmp/bowerbird-release-windows-26.10.2801/`；`rollback.sh` 恢复网关基线且保留旧包，不自动降级客户端。不能回滚到无生成网关的官网。未替用户安装／重启应用；故障电脑完整生成与账单、真实用户库升级、跨 WebView 拖放／剪贴板、HDR HEIC 和 Mac 原生仍待实机验收。

## Windows 26.10.2401 已发布（2026-10-24）

2026-10-24 20:24:31（北京时间）完成公网复核。源码 **fd948497** 已存档并推送 dev 后冻结构建，包含视频导入、创作框 H3 首尾帧／环境安装与驱动指引、项目管理／删除预检与剩余结果处理、右键取消连线、视频复刻多来源及普通文本／语音转写、分类内部英文规则、Bcoin 账号／试用与工作流门控、设置精简及中文错误提示、中文／English 安装语言选择。图谱保持隐藏；只读代码 MCP 仅存档，不打入安装包。SQLite **0045**，Cloud **0075 + jev-proxy v10** 已先行上线；原 Worker、价格和其他 Edge 保持，0068/GPT/Cloud 视频与真实支付未开启，Mac ARM 801／Intel 1501 清单不变。

TypeScript／Vite、Rust **700 passed / 24 ignored**、18 组桌面 Chromium、前端逻辑／Bcoin 与分类 PGlite、24 项 Deno、32 项 Worker、官网错误提示／网关／更新和构建通过。初轮测试环境缺 Playwright／FFmpeg 与工作目录已修正复跑；Rust 旧免费每日 10 次断言按已上线 Bcoin 规则修正后全量通过。双语实际 NSIS 隔离安装／重装／应用内更新保留登录和失败重试通过；最终生成脚本确认两种语言、选择器及原安装钩子。

安装包 `Bowerbird_26.10.2401_x64-setup.exe`：**84750683 bytes**，SHA-256 `9f05a62f3ffe5cd93ea849402eb214321de96aea965be2e298e4c50e7d9a1d03`。985 个冻结输入与 Git 提交核对、67 个资源、x64／版本／解包字节、原 updater 公钥验签及篡改拒绝通过。包内原生等待、生产 bundle 和原生媒体回归通过；未初始化真实用户库。

先上传 TOS 版本化包／签名／哈希／清单，经 TOS／CDN 完整下载哈希、Range 206 及 CDN 包原公钥验签，再切官网双首页、Windows 清单与下载配置，同时发布已确认的中文错误提示静态文件。候选／现役／公网更新入口、三平台清单、签名、静态文件哈希、后台／旧包及账号／下载授权回归通过。现役 `/opt/bowerbird/website-releases/20261024-windows-26.10.2401`，回滚 `/opt/bowerbird/website-releases/20261023-windows-26.10.2301`；其他文件逐一核对，保留账号代理、原配置、Mac 及旧包。

本机证据 `.tmp/release-windows-26.10.2401/`；服务器脚本和报告 `/tmp/bowerbird-release-windows-26.10.2401/`，`rollback.sh` 恢复上一官网目录，不自动降级已安装客户端。Cloud 保留 0075 账本，旧接口备份见本机 `cloud/rollback/`；新版客户端仍在线时不能回退到不支持英文协议的接口。本轮未调用付费模型或替用户安装／重启应用；真实用户库升级、全新 H3 安装／GPU、分类线上质量及 Mac 原生验收仍待实机确认。

## 2026-10-24 VPS 历史目录清理

经用户确认，30 个过时官网发布目录与 8 个重复临时安装包已清理；下文对应的旧回滚路径为历史证据，不再可直接使用。当前官网 `20261023-windows-26.10.2301`、最近两份回滚 `20261023-cdn-distribution`／`20261023-comfy-tos`、含独有视频的 `20260824191404` 保留。现役目录内旧安装包仍在，三平台清单保持，旧包公网 HEAD 通过；55 份旧环境配置另存 VPS 受限备份，部署脚本和验收报告保留。完整清单、空间和核验见 [VPS 清理记录](../apps/cloud/DEPLOY.md#2026-10-24-vps-磁盘清理已完成)。

## Windows 26.10.2301 已发布（2026-10-23）

2026-10-23 12:20:18（北京时间）公网复核通过。源码与文档同次存档 **4156e8e0** 并推送 dev 后冻结构建，包含视频复刻任务管理与四步工作流交付、Pro/Studio H3 权限及入口修复、魔搭优先／TOS 回退安装与自动比例、原生视频封面及元数据读取、项目管理、生成卡片布局／视频卡样式、画布筛选及积分展示；统一存档已上线的 2203 账号网关、后台用户管理 0069、ComfyUI 下载授权及 TOS/CDN 分发。SQLite 保持 0044；本轮未重新部署云函数、应用 0068 或启用 GPT，Mac ARM 801／Intel 1501 清单逐字节保持。

TypeScript／Vite、Rust **669 passed / 22 ignored**、H3 合成上传／自动尺寸／恢复 1 项、13 组桌面 Chromium、8 项前端逻辑、11 项官网网关、8 项 Deno 权限协议、两个 Edge 入口类型及后台 PGlite／界面回归通过。初轮 Playwright 解析和主页旧瀑布流夹具失败，修正测试后通过；前期记录的 16 项类型错误本轮未复现。第三方许可保留原文（含原行尾空格），其他源码通过 diff 检查。

安装包 `Bowerbird_26.10.2301_x64-setup.exe`：**84647957 bytes**，SHA-256 `e76e68adebe093dc036d73881310afa50fe58b00b3c1539856cc212d80cad1a0`。953 个冻结输入与 Git 提交核对、67 个资源、x64／版本／解包字节（仅 NSIS marker 差异）、原 updater 公钥验签及篡改拒绝、应用内更新保留登录钩子通过。包内原生等待 6 项、生产 bundle 3 项、原生媒体 5 项元数据／2 项实际封面与旋转像素／2 项坏文件拒绝通过；这些 worker 未初始化账号或用户库。

先向 TOS 上传版本化安装包／签名／哈希／清单，完成 TOS 和 CDN 全量下载哈希、Range 206 及 CDN 下载包原公钥验签后，才切换官网 Windows 清单、双首页及下载配置。候选、现役、公网分别通过更新入口 GET/HEAD 307/no-store、三平台清单、签名、首页／资源／下载配置、健康检查、后台、旧包和账号／ComfyUI 未授权拒绝回归。现役 `/opt/bowerbird/website-releases/20261023-windows-26.10.2301`，回滚 `/opt/bowerbird/website-releases/20261023-cdn-distribution`；复制现役并只改变五个发布文件，其余文件哈希一致，保留账号网关、后台、下载授权和原配置。旧包保留，回滚不降级已安装客户端。

证据与本机脚本 `.tmp/release-windows-26.10.2301/`；服务器脚本及报告 `/tmp/bowerbird-release-windows-26.10.2301/`，回滚入口 `rollback.sh`。未替用户安装／重启应用或执行付费模型；全新 44 GB H3 安装、真实 GPU 自动比例、原机视频、旧版原生升级／登录保留及 Mac 原生编译仍待实机验收。

## 火山 CDN 下载地址（2026-10-23，已上线）

2026-10-23 **11:48:08（北京时间）** 公网验收通过：双首页、Windows 下载配置及三平台更新清单的安装包 URL 改为 `https://cdn.bowerbird.cn/`，对象路径保持。更新检查与清单仍由官网提供并返回 `no-store`；Windows **26.10.2203**、ARM **26.10.801**、Intel **26.10.1501** 的版本、签名、发布时间与包字节不变，ARM 1502 未启用。源码双首页与 server 默认 URL 同步。

- 5 个现役安装／更新包经 CDN 完整 GET 的大小、SHA-256 均与原 TOS 迁移清单一致；Range 返回 206，缓存响应为 `TCP_HIT`。三份签名与原清单一致。
- 从现役 `20261023-comfy-tos` 复制候选，仅改双首页、server、环境配置中的下载 URL 和三份更新清单，其余文件哈希一致；大包使用硬链接。候选、现役与公网回归通过，覆盖更新 GET/HEAD、清单与签名、首页资源、下载配置、后台、旧包、账号入口及 ComfyUI 未授权拒绝。
- 现役目录 `/opt/bowerbird/website-releases/20261023-cdn-distribution`，回滚目录 `/opt/bowerbird/website-releases/20261023-comfy-tos`；回滚时原子恢复 `/opt/bowerbird/website` 链接并重启 `bowerbird-website.service`。证据及脚本在本机 `.tmp/cdn-distribution/` 和服务器 `/tmp/bowerbird-cdn-distribution/`。
- 本次只切桌面安装包分发。ComfyUI 模型仍优先魔搭，Portable／模型回退仍走受控原始 TOS 签名 URL。当前 CDN 的 `/comfyui/` 路径可匿名读取，不能把 TOS 对象 private 等同于 CDN 访问受限；未配置 CDN 访问鉴权前不将该路径用于受控安装下载。本次未修改 CDN 账户配置。
- 未重新打包客户端；同日 H3 权益状态 IPC 修复不包含在上述已发布包内。国内不同运营商性能及真实旧客户端原生升级仍需实机验收。

## 火山 TOS 分发迁移（2026-10-23，已上线）

按用户决定，后续安装包及 ComfyUI 资源以火山引擎 TOS 为目标存储。本次先完成桌面分发迁移：桶 `bowerbird`，地域 `cn-guangzhou`，公网基地址 `https://bowerbird.tos-cn-guangzhou.volces.com`。本机配置在根目录 `.env.tos`，由现有 `.env.*` 规则忽略；AK/SK 仅用于本机上传，不写入官网、应用或版本清单。桶整体权限未改，仅本次公开分发对象设置 public-read。

共上传并验证 **22 个对象**：Windows 26.10.2203 安装包、Mac ARM 26.10.801 与 26.10.1502 的更新归档/DMG、Intel 26.10.1501 更新归档/DMG，附原签名、SHA-256 文件及四份 TOS 版本化清单。Windows 对象前缀为 `windows_package/`，Mac 为 `mac_package/`，不可变清单为 `updates/<platform>-<version>.json`。完整文件保持原始字节；四份更新包通过原公钥验签及篡改拒绝。所有对象完成本机关闭代理后的完整 GET 哈希核对和 Range 206 检查。ARM 1502 仅迁移保存，未将当前 ARM 通道从 801 升级。

2026-10-23 **01:12:45（北京时间）** 公网验收通过。官网双首页下载、Windows 下载配置和三平台自动更新清单中的包 URL 已切到 TOS；应用检查入口仍为官网 `/api/desktop-update/<platform>`。当前通道仍为 Windows **26.10.2203**、ARM **26.10.801**、Intel **26.10.1501**。版本、发布说明、签名及发布时间未改，未重新打包。源码双首页及 server 默认 Windows URL 同步到本次分发地址，避免旧源码默认仍指向 902。

现役目录 `/opt/bowerbird/website-releases/20261023-tos-distribution`，回滚目录 `/opt/bowerbird/website-releases/20261022-user-admin`。从真实现役目录复制候选，仅修改七个文件：三份清单、双首页、server 默认下载 URL 和 `.env.production` 中 Windows 下载 URL；其余文件逐一哈希一致，保留账号代理、用户管理后台与原配置。历史大包通过硬链接保留，未重复占用服务器磁盘。候选、现役、公网验证覆盖 GET/HEAD 更新入口、no-store、清单和签名、首页与静态资源、下载配置、健康检查、后台、旧安装包以及火山 Windows 包完整哈希。健康检查原协议为 204，首次候选脚本误断言 200 已修正，未因此切换失败候选。

本机证据与可重入上传脚本：`.tmp/tos-migration/`（`migrate.py`、`uploaded.jsonl`、四份 TOS 清单、`site-prepared.json`、候选/现役/公网报告）；服务端脚本和报告 `/tmp/bowerbird-tos-migration/`。回滚使用同目录 `rollback-site.sh`，恢复到上述 user-admin 目录并重启 `bowerbird-website.service`；已下载的版本不降级。原 R2、官网旧包及目录均保留。后续发布应先向 TOS 上传并验证新包，再切官网清单；旧 `macOS/release.sh` 的 R2 上传路径不代表当前生产分发目的地。

**边界：** 上述 01:12 分发切换仅涉及桌面安装包；同日 **03:01** 已将 ComfyUI 的 6 个资源（44,048,479,273 bytes）及许可/来源文档保存为 TOS 私有对象，完整回读哈希和 Range 校验通过。随后受控下载服务已上线，安装器源码接入 TOS 并进一步改为魔搭优先、TOS 回退；客户端尚未打包发布。当前规则与验收见 [本机 H3](COMFYUI-LOCAL-VIDEO.md)，最新桌面分发域名以上方 CDN 记录为准。

## Windows 26.10.2203 已发布（2026-10-22）

2026-10-22 17:59:15（北京时间）完成发布后公网复核。账号链路改走官网受控入口，覆盖微信、邮件 OTP/验证/PKCE、刷新、权益及兑换；保留 2202 的简短错误提示、原用户鉴权和权益签名。生成、分类及 Storage 路由保持。网关协议与邮件模板/回滚见 [Cloud 部署](../apps/cloud/DEPLOY.md#55-桌面账号官网网关2026-10-22)。源码基线 `3602f454`（2202 发布记录）加本轮工作区增量，未声称新改动已提交；构建输入冻结哈希与补丁保存在 `.tmp/release-windows-26.10.2203/`。

安装包 `Bowerbird_26.10.2203_x64-setup.exe`：**84,581,158 bytes**，SHA-256 `a9c3db62d215dd5868dcc7d62dc5b8a2e430b11d24cea891cb846ac56812482a`。Windows 清单 SHA-256 `74d9ed63d91f37cb54af4c0698041c353030e83f4414c531838c006cd24fd0ec`，现役 `server.mjs` 为 `3d78116f07b47d9afcd49e9497561dd22a88329508b0099615b72fe392200ce3`。929 个冻结输入、67 个资源、x64/版本、解包主程序与构建字节（仅 NSIS marker 差异）、内置网关地址及升级保留登录钩子已核对；原 updater 公钥验签与篡改拒绝通过。Rust Cloud 44 项、Node 网关 10 项、生产账号文案 5 项、官网更新入口及 TypeScript 通过。

先上传不可变包，17:57:05 完成完整公网下载/验签，再切 Windows 清单、双首页和下载配置；候选与现役再次完整读取包核对哈希，17:59:15 核对公网三平台清单、链接、签名文件、包大小及登录网关。Mac ARM/Intel 清单逐字节保持。现役 `/opt/bowerbird/website-releases/20261022-windows-26.10.2203`；桌面发布回滚目录 `/opt/bowerbird/website-releases/20261022-account-gateway`，其仍保留账号网关和 2202 清单，不能回滚到不支持新账号路径的旧官网。服务器脚本/证据 `/tmp/bowerbird-release-windows-26.10.2203/`；保留旧包及独立配置/清单，仅对不可变下载包共享硬链接以节省磁盘。

真实临时账号的邮件验证、刷新及 Ed25519 权益通过，已清理；没有发送真实邮件或调用付费模型。另一台电脑的扫码回跳、真实 PKCE 邮件投递及用户库原生升级尚待实机确认，本轮未替用户安装或重启应用。

## Windows 26.10.2202 已发布（2026-10-22）

2026-10-22 15:57:14（北京时间）完成公网验收。源码／测试／版本／文档存档为 `d6bad0c39fc582c1f177929516f2104b4461f3a6` 并推送 dev 后冻结构建。包含素材库分页与虚拟瀑布流、分类规则继承／来源详情、统一模型额度菜单、视频单行底栏、点击循环视图、登录提示／诊断及关闭首启自动引导；SQLite 0043/0044。云端 jev-proxy v6 已上线，新版 matching_version=8 使用 42%，旧版无字段继续 30%，未知版本在推理前拒绝；已部署源码下载核对一致，其他函数版本保持，未应用数据库迁移或部署 Worker。0067 token 账本保持；GPT 2.5 仅存档，0068 未应用、未启价。

TypeScript、Vite、Rust **652 passed / 21 ignored**、50 项逻辑、14 组 Chromium、13 项 Deno、分类及 GPT 价格／结算 PGlite、Worker 类型与密钥隔离通过。Rust 一次并行复跑遇到临时文件占用，最终串行全量通过；素材库旧夹具重复点击前置操作已适配新语义。更早专项记录的 16 项类型错误和 CLI 路径失败未在最终检查复现。

安装包 `Bowerbird_26.10.2202_x64-setup.exe`：**84582408 bytes**，SHA-256 `77e40d9f71024f928b7ae67588068380b35e6e038b4840804cdbf03748b02ca8`；Windows 清单 SHA-256 `185b868cfdf5ed89b0cda8537559b7d1efb0cc2fa4b010fc8975aeacf402d963`，server.mjs SHA-256 `3e125dbfb5c77f4976233cb6f18e4b342856e7a023889845a3c00febba783ba6`。929 个冻结构建输入与 Git 提交核对，x64/版本、67 个资源、解包主程序一致（仅 NSIS marker），原公钥验签与篡改拒绝、应用内更新保留登录钩子、包内原生等待 6 项及生产 bundle 3 项通过。

先上传不可变包并完整公网下载／验签，再切换清单与官网。候选 4174、现役 4173、公网分别通过三通道 GET/HEAD 307/no-store、清单、首页／静态资源、下载配置、健康／后台、历史包及完整新包哈希。Mac ARM 26.10.801 清单 SHA-256 `06f74a3ebf68ed197dd0ceba186ebc33903eaaba8115b082dc5c1ebe35f7db76`、Intel 26.10.1501 `70b092e3fced6f4f598efd8948e229cdef80a2ac364ecbbd6ec24294abf01e4e` 逐字节保持。

现役 `/opt/bowerbird/website-releases/20261022-windows-26.10.2202`，回滚 `/opt/bowerbird/website-releases/20261022-windows-26.10.2201`；本地证据 `.tmp/release-windows-26.10.2202/`，服务器 `/tmp/bowerbird-release-windows-26.10.2202/`，云端旧代理在本地 cloud/rollback。桌面回滚入口不自动降级已安装客户端；云端 v6 兼容旧桌面，通常保留，不在新版客户端仍运行时恢复只支持 30% 的旧代理。未执行真实用户库安装／重启或付费模型；原机微信故障根因、真实旧版升级／登录保留、大库长期性能仍待实机验收。

## Windows 26.10.2201 已发布（2026-10-22）

2026-10-22 10:04:26（北京时间）完成公网验收。按用户确认，先将源码／测试／版本／文档存档为 `f98283eceecee12d17b8d31f3951cffb4e5ee5f4` 并推送 dev，再构建签名发布 Windows 26.10.2201。相对 26.10.1001 累计纳入文件优先工作区、分类素材库／全部图片、画板内容与交互、Agent 图片交付／完成触发恢复、视频复刻及原门控下的 H3；SQLite 0034–0042 随桌面升级。当前新增自动分类仅接收启用后入库素材，不补扫旧库、停止后不接回旧任务；轻动效保留原背景并遵循系统减少动态效果设置。

发布前 TypeScript、Vite、离线 Rust 643 passed / 20 ignored、50 项前端逻辑、13 组 Chromium 界面回归、独立 CLI 假凭据／临时注册表及实际 NSIS 登录钩子通过。导航回归只等待有限动画，防止新增循环微光使测试永久挂起。初轮沙箱 pnpm realpath、Tauri 资源及浏览器资源访问被拒，正式记录以获准沙箱外的隔离验证为准；旧 canvas-workflow-runtime 脚本初轮因沙箱访问失败，未计入通过项，其完成触发／队列／调度／交付路径由对应专项回归覆盖。源码与版本已同次提交，构建输入已冻结到该提交；临时产物、无关素材及并行 Cloud 用量统计改动不纳入本次。

发布前官网基线 `/opt/bowerbird/website-releases/20261015-intel-26.10.1501`，Windows 清单为 26.10.1001。Mac ARM 26.10.801 清单 SHA-256 `06f74a3ebf68ed197dd0ceba186ebc33903eaaba8115b082dc5c1ebe35f7db76`，Intel 26.10.1501 为 `70b092e3fced6f4f598efd8948e229cdef80a2ac364ecbbd6ec24294abf01e4e`；本轮已逐字节确认两份 Mac 清单保持。使用原 Windows updater 私钥，先上传不可变包并完成完整公网下载／验签，再切换 Windows 清单、双首页链接及下载配置；现役目录保留作回滚。证据目录 `.tmp/release-windows-26.10.2201/`。安装包、签名与公网验收已完成；真实用户库原生升级仍待实机验收，本次不代用户安装、重启或执行付费任务。

安装包 `Bowerbird_26.10.2201_x64-setup.exe`：**84544883 bytes**，SHA-256 `e7429d7a9f26674e3e0f61f2dd6666bb2eb376d446885ac9aa98ec430ca9ac9d`。Windows 清单 SHA-256 `1dd6275b3dc1ab1b95d52c167c7ae9e2c0f4777be35451f6193639ee4df1f04e`，现役 server.mjs SHA-256 `17ea2a4291be72437dd94d738d311f89796b558609200b9c64fb8f606da5c684`。909 个构建输入与已存档 Git 提交及冻结副本核对通过，仅 Cargo.toml 换行规范化；x64、包版本、解包主程序（仅 NSIS marker 差异）和 67 个引导／示例／扩展资源一致。编译期间共享工作区另有素材库增量，逐文件以存档提交校验构建副本，未把后续未提交改动混入此包，排除清单见 result.json。原公钥验签与篡改拒绝、包内原生等待 6 项及生产 bundle 3 项通过。生产开关下 Codex Agent 与两组图片交付回归通过；旧 images 脚本仍断言已移除的 session 端口，未把原脚本计为通过，临时副本仅修正为当前 image 端口后保留并通过全部交付／恢复／失败／取消检查，同时验证统一图片口专项。

先上传新版本不可变安装包、签名及哈希，完整公网下载核对后再发布清单；候选 4174、现役 4173、公网分别通过三通道 GET/HEAD 307/no-store、清单、双首页／静态资源、下载配置、健康／后台、旧包保留及完整新包哈希。现役 `/opt/bowerbird/website-releases/20261022-windows-26.10.2201`，回滚 `/opt/bowerbird/website-releases/20261015-intel-26.10.1501`。本地证据 `.tmp/release-windows-26.10.2201/`，服务器 `/tmp/bowerbird-release-windows-26.10.2201/`；保留构建输入哈希、验证报告和部署／回滚脚本。本次未在用户真实库执行安装升级或付费生成，原生升级／登录／数据保留仍需实机验收。

## Intel Mac 26.10.1501 已发布（2026-10-15）

2026-10-15 23:58:45（北京时间）公网复核通过。按用户要求发布 R2 现成 Intel 包，本轮不合并 Mac 源码、不重新构建。官网新增 Intel DMG 下载按钮，两份首页平台说明同步；自动更新 darwin-x86_64 首次由 404 切为 26.10.1501。Windows 26.10.1001、M 系列 Mac 26.10.801 清单逐字节保持，server.mjs 与环境配置保持。

更新包 Bowerbird_26.10.1501_x86_64.app.tar.gz：87,365,199 bytes，SHA-256 983a99d0695468ebcda36b0210e373f54bc82dd63f4ace23408507143069528d；DMG Bowerbird_26.10.1501_x86_64-updater-installer.dmg：88,167,708 bytes，SHA-256 43795d39867adeb133460bf588fd492854846e775f3f052baafd197667a69740。两者均完整下载匹配上传方哈希，继续由 R2 mac_package/ 托管。清单采用新上传的 darwin-x86_64-26.10.1501.json，官网清单 SHA-256 70b092e3fced6f4f598efd8948e229cdef80a2ac364ecbbd6ec24294abf01e4e；R2 固定 darwin-x86_64.json 本轮仍是 26.9.2002，不能作为最新版来源，未改写 R2 文件。

旧 Mac 公钥验签、篡改拒绝、signature 与 .sig 一致、包内 26.10.1501/x86_64/旧公钥通过。首次检查未找到连续官网 URL 是检查方式误判：Intel 编译器以 movabs 和分段 store 构造字符串，重建得到 https://bowerbird.cn/api/desktop-update/{{target}}-{{arch}}；不是缺少端点。首次缺 .sig/新清单为真实 404，补传后验签通过再发布。后续 Intel 检查不能只依赖完整 URL 字节搜索。

上传方发布说明包含本机文件浏览/外部图片引用、可选 Jev 分类、截图微调、缩略图调节及 SQLite 0034；这些按上传方清单记录，本轮仅验收分发产物与官网链路，不据此声称与当前 Windows 源码完全一致。未执行 Intel 原生安装、重启、登录/数据迁移或 Apple 签名/公证验收。

现役 /opt/bowerbird/website-releases/20261015-intel-26.10.1501，回滚 /opt/bowerbird/website-releases/20261010-windows-26.10.1001（Intel 回到未发布）。从现役复制候选，仅添加 Intel 清单和两份首页入口；候选 4174、正式 4173、公网的三通道 GET/HEAD 307/no-store、Intel 清单 200、首页/资源/下载配置、健康/后台、旧 Windows 包及 R2 包大小通过。源码两份首页同步 Intel 入口，其余历史版本快照保持；后续部署继续从现役复制，不能用仓库旧 Windows 902 快照覆盖线上 1001。

证据在本地 .tmp/release-intel-26.10.1501/（完整包/DMG/签名/清单、artifact-report.json、prepare.mjs 的 x86_64 URL 重建、候选/正式/公网报告、部署/回滚脚本）及 VPS /tmp/bowerbird-release-intel-26.10.1501/（清单、报告、部署/回滚文件）。

## Apple Silicon 26.10.1502（2026-10-15，R2 已交付，官网待切换）

本次按用户要求完成更新、存档、推送后发包。源码包含 `53c3c6a` 的双线合并及新增工作流分享 schema v4（循环起点/轮次/整表、个人视觉规范仅分享卡片结构、空白输入导入）；版本提升至 26.10.1502，SQLite 0034，沿用原 Mac updater 公钥和本机稳定代码签名。仅构建 Apple Silicon；其他平台接收源码后分别构建。存档后从固定提交快照构建，产物保留在 `macOS/dist/`，签名私钥与临时输出不入 Git。

本轮追加验证：分享 27 项与真实 React 导入/导出/重载、模板 34 项、编排协议 52 项/22 次反馈、Rust 模板 7 项、TypeScript/Vite production、Mac 发布工具签名/篡改回归及 diff 检查通过；均使用临时库/合成 IPC，未调用真实模型。

发布前通过本机 12000 代理重新核对：官网 ARM 26.10.801，Intel 404。后续记录实际构建、上传、验签与官网切换结果，不把上传等同于更新通道已发布。

**本轮结果：** 源码及版本已存档并推送 `origin/mac@5fecb7c2c82641e636a5a4f86ef4d55c3c34ff34`；固定提交快照构建的签名 Apple Silicon 更新归档、DMG、签名/哈希与版本化清单共六件已上传 R2，完整公网下载哈希与本地一致，公网归档再次通过原 Mac 公钥验签。验证时间 `2026-10-15T14:31:26.741611+00:00`。后续文档提交不改变安装包代码基线。

| 产物 | 字节数 | SHA-256 |
|---|---:|---|
| `Bowerbird_26.10.1502_aarch64.app.tar.gz` | 87,077,757 | `89aad2e8657931bb9acbb9658b6a97c605fa58b422ffa2e17a93b33a7a9a3e82` |
| `Bowerbird_26.10.1502_aarch64-updater-installer.dmg` | 87,487,656 | `ee766d23293cb62347ffa13f0db91a979a2940a75b6d8e5b50ddc04024739dc8` |
| `darwin-aarch64-26.10.1502.json` | 1,317 | `30744db09149c645b9bae544fad6973816663a514599fb392402a7a65d2f2b18` |

本机核验：1,336 个存档文件与构建快照一致、67 个内置资源与源码一致、tar 内 72 个文件内容及执行权限一致；包内 26.10.1502/arm64/`bowerbird` 协议、Cloud 公共端点与发布 Key、原 Mac 公钥及 Windows 公钥缺席通过。原 updater key id `0b5a2efc4865664f`，主签名/可信备注及篡改拒绝通过；`Bowerbird Local Code Signing` 代码签名严格验证、DMG 完整性、只读挂载的 Applications 链接、背景、`.DS_Store` 与应用一致性通过。未做 Developer ID 公证，未替换本机安装或对正式用户库执行升级、真实账号/模型验收。此前 debug/合成 IPC 验证不能等同于本包原生升级全链路。

构建配置：隔离快照只补入本机现有 Cloud 公共配置白名单；初次发现公共配置未进入 Git 快照即中止，最终产物已确认嵌入。共享依赖路径使 pnpm 自动安装检查误判，固定快照复用同锁文件依赖并将该检查设为 warn，未重装或改锁文件。私钥、上传凭据不入 Git/安装包。

[Apple Silicon DMG](https://pub-5e4c00c218cd4682b622cbab5e58563e.r2.dev/mac_package/Bowerbird_26.10.1502_aarch64-updater-installer.dmg)；[版本化更新清单](https://pub-5e4c00c218cd4682b622cbab5e58563e.r2.dev/mac_package/darwin-aarch64-26.10.1502.json)。本地文件 `macOS/dist/Bowerbird_26.10.1502_aarch64-updater-installer.dmg`；证据 `macOS/dist/verification/release-26.10.1502/`，含固定提交、构建/回归/本地验证、R2 上传及公网报告。

**官网尚未切换：** 本机没有 SSH 配置、私钥或 agent 身份，已向用户请求发布连接方式。发包后只读核验官网 ARM 仍为 **26.10.801**（清单 SHA-256 `06f74a3ebf68ed197dd0ceba186ebc33903eaaba8115b082dc5c1ebe35f7db76`）、Windows **26.10.1001**、Intel **404**。发布端取得本版已验签清单后，从现役站点复制候选，仅更新 ARM 清单与两份首页的 ARM 下载入口，候选核验后原子切换并保留旧目录回滚；不得用仓库旧首页整体覆盖现役 Windows，也不要替换 Intel 或 updater 公钥。R2 已交付不表示应用内更新已上线。

## Intel 26.10.1501 原 Mac 密钥补签（2026-10-15，官网待切换）

签名机经系统已配置的 `127.0.0.1:12000` 代理 fetch，隔离工作树同步 `origin/mac@c718c0b`。本机开发分支 `4cc1faf` 与远端已有分叉，未合并或移动其未提交工作；本轮仅接续 `ef6b6f0` 构建的现成 Intel 文件，不重编译、重压缩或重新 codesign 已有应用。下载交接 ZIP 后校验总哈希、CRC 和内部 SHA256SUMS；沿原 `macOS/.signing/updater.key` 给 tar 原字节补签，不替换更新密钥。交接脚本验证原公钥主签名、可信备注、原包哈希和篡改拒绝后生成版本化清单。

| 文件 | SHA-256 |
|---|---|
| `Bowerbird_26.10.1501_x86_64.app.tar.gz`（原包保持） | `983a99d0695468ebcda36b0210e373f54bc82dd63f4ace23408507143069528d` |
| `Bowerbird_26.10.1501_x86_64.app.tar.gz.sig`（新增） | `86af69dc05ef3de7d82e83fb2d5a169213ca02b4e2db94549245fe719d3a1e7d` |
| `darwin-x86_64-26.10.1501.json`（新增） | `70b092e3fced6f4f598efd8948e229cdef80a2ac364ecbbd6ec24294abf01e4e` |

新增签名和清单已上传同一 R2 `mac_package/`，包 URL 继续使用下节原 Intel tar；原 DMG 与 ZIP 保持。公网完整下载原包为 87,365,199 bytes、哈希符合上表，并用公网 `.sig` 复验原公钥主签名与可信备注；公网清单/签名与本地逐字节一致。包内 Info.plist 26.10.1501、Mach-O x86_64、`codesign --verify --deep --strict` 和 DMG `hdiutil verify` 通过；同步后的 `macOS/update-release.test.mjs` 通过。下节 482 项 Rust/界面/构建为 Intel 出包机已有证据，本轮没有重跑。未启动实际应用、写用户库、调用模型、执行原生升级或 Apple 公证。

签名机本地产物 `macOS/dist/intel-26.10.1501-signed/`；证据与候选脚本 `.tmp/intel-sign-26.10.1501/`。已根据现役双首页准备 Intel DMG 按钮和平台说明，保留当前 Windows 26.10.1001、ARM 26.10.801 链接。**官网 Intel 通道仍为 404，尚未完成切换**：签名机 SSH agent 无身份，现有配置不含 VPS 登录方式，不能用 R2 凭据修改 VPS 文件。待提供可用 SSH 后，从现役网站复制候选，新增 `downloads/updates/darwin-x86_64.json` 与双首页 Intel 入口，验证后原子切换；不覆盖现役 server/env/Windows/ARM 清单，保留原目录回滚。R2 版本化清单可直接用于发布侧接续。

## Intel 26.10.1501 存档与 R2 交接（2026-10-15）

本次用户明确交付范围：存档推送后构建 Intel 文件并上传 R2，另一台机器用既有 Mac updater 私钥签名。无需本机提供替代私钥，不切官网清单，不新建正式 `darwin-x86_64.json`。源码包含本机文件/外部图片引用（SQLite `0034`）、Jev 图片分类与 Cloud 补标签、分类管理、截图预热/像素微调、自适应素材缩略图/标签筛选与单行工具栏。无云端代码部署或云数据库迁移。

2026-10-15 只读公网复核：`darwin-aarch64` 最终 GET 200、version **26.10.801**；`darwin-x86_64` 最终 GET 404。本页 10 月 8 日“官网待切换”是历史记录，现已被公网事实取代。Windows 本轮未重新核验。

Rust 全量 **482 passed / 0 failed / 10 ignored**；画板逻辑 **132/132**、删除契约 **5/5**、六组隔离 Chrome UI（本机文件、素材库布局、工具栏、分类、截图、画板素材栏）、TypeScript/Vite、Mac 更新签名/篡改工具与官网更新路由全部通过。首次沙箱运行的 14 项回环监听权限失败在获准监听后全量复跑通过；真实模型/下载等 ignored 项未启用。保留既有 Rust 警告和 Vite 大 chunk 提示。源码先存档并推送 `ef6b6f0`，再从该提交的隔离快照构建，防止混入并行修改。本地证据 `macOS/dist/verification/release-26.10.1501/`。本机既有 `Bowerbird Local Code Signing` 试签及严格校验通过；它与 updater 签名/Apple 公证不同。真实付费模型、跨屏 DPI、原生旧版升级及 Windows/ARM64 不在本轮验收范围。


**本轮结果：** 源码 `ef6b6f00a12e8d535a02e6733857f3c3b623936d` 已推送 `origin/mac`；Intel 26.10.1501 DMG、待签名更新归档与签名交接 ZIP 已构建并校验。R2 **已上传并公网核验**：使用用户补充的目标桶 S3 凭据上传更新归档、DMG、签名交接 ZIP 及各自 `.sha256`，共六件；远端大小/哈希元数据及公网完整下载 SHA-256 全部与本地一致。此前登录阻塞已解决，未申请 Workers 管理权限。官网清单未改。构建使用该提交隔离快照；构建期间新出现的 Jev score / 三维标签等并行修改保留在原工作区，不包含在本包。

| 产物 | 大小（bytes） | SHA-256 |
|---|---:|---|
| Bowerbird_26.10.1501_x86_64.app.tar.gz | 87,365,199 | `983a99d0695468ebcda36b0210e373f54bc82dd63f4ace23408507143069528d` |
| Bowerbird_26.10.1501_x86_64-updater-installer.dmg | 88,167,708 | `43795d39867adeb133460bf588fd492854846e775f3f052baafd197667a69740` |
| Bowerbird_26.10.1501_Intel_Signing.zip | 175,545,282 | `dace40631613edd84515692948ec624bade7b9846e7eff9248159fcd1c722cd9` |

发布侧检查：461 个源码输入指纹、67 个内置资源、包内 26.10.1501/x86_64/协议注册、原 Mac 公钥且无 Windows 公钥、代码签名 `--deep --strict`、DMG 完整性与固定布局/Applications 链接/应用一致性、tar 内 72 文件字节及执行权限、交接 ZIP CRC 与 SHA256SUMS 均通过。更新入口核验到冻结配置，未声称可在优化后二进制中直接搜索完整 URL。交接目录附原公钥、说明、发行说明及离线验签/生成版本化清单工具；没有正式 `.sig` 或更新清单。

上传完成时间：**2026-10-15 19:41:03 CST**。签名机可下载 [Intel 签名交接 ZIP](https://pub-5e4c00c218cd4682b622cbab5e58563e.r2.dev/mac_package/Bowerbird_26.10.1501_Intel_Signing.zip)，先校验 SHA256SUMS，再使用原 Mac updater 私钥给归档补签，按附带 README 生成版本化 Intel 清单。原始更新包与 DMG 同在 `mac_package/`；本轮没有 `.sig`、未发布官网自动更新清单。上传/公网逐文件证据见本地 `r2-upload-report.json`、`r2-public-report.json`。

## Windows 26.10.1001 多张画板结果引用修复已发布（2026-10-10）

2026-10-10 18:25:08（北京时间）完成公网验收。用户明确要求存档并发布。修复创作器把多张正常引用的生成结果误判为必须唯一选择的续作父结果：无唯一父结果时新建线程，保留全部参考图和精确节点；显式继续/重试保持原线程。代码、测试、版本与项目文档统一存档为 3d46e3a20ea439c971edf813e2330978e808e397，已推送 dev，发布证据在本节补充。Windows 从 26.10.904 升至 26.10.1001，沿用原签名密钥与应用内更新保留登录规则；Mac 26.10.801 保持。

安装包 `Bowerbird_26.10.1001_x64-setup.exe`：83852158 bytes，SHA-256 `86dde7f8e6aaaaa16fa6e4d6f3c016fe04e43e259a8f4cc3c69378ceeaef9e70`。Windows 清单 SHA-256 `88c7223383b502613c29f744d288e0a348f245c6bbac42e9d76ab142361113d3`；现役 server.mjs SHA-256 `9071c012f9de9535bac946554676ef48c2d760c36307d91967dc757a2cd8da91`。666 个构建输入已冻结并与 Windows/.work 核对，仅 Cargo.toml 换行规范化；x64/版本、解包程序一致性、67 个资源、更新保留登录钩子及包内原生等待 6 项通过。

本轮新增回归在修复前复现原报错；修复后逻辑 **70/70**、真实画板/创作器合成 IPC **3 组**、实际生产包父结果逻辑 **3 项**、TypeScript/Vite、官网更新路由与正式 Rust/NSIS 构建通过。Rust 及 NSIS 钩子相对 26.10.904 无内容变化，复用 903 的 **465 passed / 10 ignored** 和 904 的实际 NSIS 假登录隔离验证，未把其计为本次重跑。原公钥验签/篡改拒绝、完整公网包下载大小/哈希通过；未调用真实模型或读写真实素材库，真实旧版安装升级仍待实机验收。

先上传不可变包/签名/哈希并完成公开下载验签，随后从现役目录复制候选，仅切换 Windows 清单、双首页版本/链接、server 默认下载地址和同名环境项；候选 4174、正式 4173、公网三通道 GET/HEAD/no-store、双首页/资源/配置、健康/后台、旧包可达和新包完整哈希均通过。Mac 清单 SHA-256 `06f74a3ebf68ed197dd0ceba186ebc33903eaaba8115b082dc5c1ebe35f7db76` 不变，Intel 404；无 Mac、Worker 或数据库部署。

现役 `/opt/bowerbird/website-releases/20261010-windows-26.10.1001`，回滚 `/opt/bowerbird/website-releases/20261009-windows-26.10.904`，旧包保留。证据位于本地 `.tmp/release-windows-26.10.1001/`（build.log、build-hashes.json、result.json、native-wait-report.json、production-bundle-report.json、public-installer-verified、候选/正式/公网报告、published.json 及部署/回滚脚本）和 VPS `/tmp/bowerbird-release-windows-26.10.1001/`。

## Windows 26.10.904 应用内更新保留登录已发布（2026-10-09）

2026-10-09 23:44:44（北京时间）完成公网验收。用户明确要求发布“更新保留登录”。NSIS 安装后钩子按 Tauri 的 `$UpdateMode` 区分：应用内更新携带 `/UPDATE`，不调用 `--reset-install-auth`，不创建 `installation-auth-reset.pending`，保留 Bowerbird 账号、权益缓存及独立 Codex/Dreamina 登录。普通手动安装/重装仍清登录；账号正常过期/撤销和权益校验不变。此前手动重装失败的 pending 标记保留，启动仍完成原重置。行为由新安装包决定，因此 26.10.903 等旧客户端通过应用内更新到本版即可保留正常登录；手动双击本版安装包仍会退出登录。

安装包 `Bowerbird_26.10.904_x64-setup.exe`：83849608 bytes，SHA-256 `5ca74a911db520d057e3d7f5b146aadc9ba12c9b65949952cffa58bd03296236`。Windows 清单 SHA-256 `2ddecae05a1463aaf0483348cfec32171e4a08116ed27b05a6b2deaf0810db0f`；server.mjs SHA-256 `06b4fa9156ea3530dbd319f56c94065c865da1627a0dd1697479e25a2650cd68`。沿用原 Windows 更新密钥；666 个构建输入冻结并与构建副本核对（仅 Cargo.toml 换行规范化），解包 x64/版本/程序一致性、67 个资源、包内原生等待 6 项及新钩子/模板更新分支检查通过。源码基线为 dev@e1fe0e8，精确输入见 build-hashes.json，本轮源码及文档统一提交。

验证：实际 NSIS + 生产钩子 + 临时目录/假登录数据，覆盖 `/UPDATE /P` 与 `/UPDATE /S` 不调用重置、不新增标记、字节保留；普通安装/同版本重装仍重置，失败保留标记、更新不抹掉旧标记、重试恢复通过。TypeScript/Vite 与正式 Rust/NSIS 构建通过。本轮功能仅改安装钩子，复用 26.10.903 的 Rust 465 passed / 10 ignored 与前端 49 项及相关 UI 记录，未重复全量；这些是上一版验证，不能记成本轮新跑。未读取真实账号、操作真实素材库或执行真实用户升级。

先上传不可变安装包并完整公网下载验证哈希、原公钥签名和篡改拒绝，再从现役复制候选，只替换 Windows 清单、双首页链接/版本、server 默认下载地址和同名环境项。候选 4174、正式 4173 与公网的三通道 GET/HEAD 307/no-store、清单、完整包下载、首页/资源/下载配置、健康/后台和旧包可达均通过。Mac 26.10.801 清单 SHA-256 `06f74a3ebf68ed197dd0ceba186ebc33903eaaba8115b082dc5c1ebe35f7db76` 不变，Intel 404；无 Mac、Worker 或云数据库部署。

现役 `/opt/bowerbird/website-releases/20261009-windows-26.10.904`，回滚 `/opt/bowerbird/website-releases/20261009-windows-26.10.903`；旧包保留。证据在本地 `.tmp/release-windows-26.10.904/`（installer-auth.log、build.log、build-hashes.json、result.json、native-wait-report.json、候选/正式/公网报告、published.json、部署/回滚脚本）及 VPS `/tmp/bowerbird-release-windows-26.10.904/`。真实旧版更新后账号/CLI 会话恢复仍待实机验收，隔离假登录验证不等于真实登录验收。

## Windows 26.10.903 视频卡片与查询恢复已发布（2026-10-09）

2026-10-09 22:52:47（北京时间）完成公网验收。用户明确要求将当前工作区 Windows 新改动打包发布。本版在 26.10.902 上增加画板生成卡片视频模式：即梦/方舟渠道、四模式、独立保存图片/视频参数、按正文引用顺序提交、沿现有连线交付并恢复原 job/turn。视频卡可复制，模板/数据包导出明确拒绝，避免丢失参数。即梦结果查询的临时传输超时每 10 秒重查同一 submit_id，连续最多额外 3 次；提交、明确远端失败或登录错误不自动重试。保留正式版 Agent、私有认证、权益及计费、安装清登录钩子。无新数据库迁移或云服务部署。

安装包 `Bowerbird_26.10.903_x64-setup.exe`：83851591 bytes，SHA-256 `df9d21f199f3d43ed8b1e2b65b3f2c56267a4069431c8c9ef94366c9d3157cb0`。Windows 清单 SHA-256 `d0cfbe9367ccade514f9e7c5926b564e4cdc2d05951218a2c6558ea73ecc545c`，server.mjs SHA-256 `6cebf4514a6e93245d90dc700bb4036ccd977359b39a2a160e1f65d98305b7b9`。沿用旧 Windows 公钥，666 个构建输入冻结并与构建副本核对（仅 Tauri 对 Cargo.toml 的换行规范化）；x64/版本、解包程序、67 个资源、安装钩子及原生无界面等待 6 项通过。源码以 base dev@fcbae726 与本轮提交为准，精确构建内容见 build-hashes.json。

验证：Rust **465 passed / 0 failed / 10 ignored**，前端视频/引用/工作流逻辑 **49/49**；视频卡双渠道四模式、保存/重载/复制、非法输入零提交及原任务恢复，当前内容追加、统一交付、工作流 UI 与更新 UI 回归通过，TypeScript/Vite 正式构建通过。初轮沙箱 realpath/资源访问失败，放行隔离验证后消除；并行编译时内存分配失败，改为串行后 Rust 全量通过。旧 canvas-workflow-runtime.test.mjs 的追加行断言在已发布 HEAD 运行时同样失败（含旧的“重跑不再追加”预期），记录为既存夹具问题，当前追加语义由 canvas-content-append 专项通过，不计旧测试为通过。未操作真实素材库、安装升级或调用付费模型。

先上传不可变签名包，完整公网下载并校验大小/哈希、旧公钥签名及篡改拒绝，再复制现役目录建立候选，只更新 Windows 清单、双首页版本/链接、server 默认下载 URL 及同名环境项。候选 4174、正式 4173 与公网的 GET/HEAD 307/no-store、清单、完整包下载、首页/资源/下载配置、健康/后台和历史包均通过。Mac 26.10.801 清单 SHA-256 `06f74a3ebf68ed197dd0ceba186ebc33903eaaba8115b082dc5c1ebe35f7db76` 保持，Intel 404；本次未发布 Mac 新版。

现役 `/opt/bowerbird/website-releases/20261009-windows-26.10.903`；回滚 `/opt/bowerbird/website-releases/20261009-windows-26.10.902`，旧包保留。证据在本地 `.tmp/release-windows-26.10.903/`（构建/测试日志、build-hashes.json、result.json、runtime-baseline.log、原生等待报告、候选/正式/公网报告、published.json、部署/回滚脚本）及 VPS `/tmp/bowerbird-release-windows-26.10.903/`。真实原生旧版安装、重启、登录重置/素材保留仍待实机验收。

## Windows 26.10.902 正式版修正已发布（2026-10-09）

2026-10-09 18:14:01（北京时间）完成公网验收。用户明确授权正式版隐藏技能/模板库入口、开放本机图文 Agent 与 Codex CLI，并替换 26.10.901。源码 dev@3250bb48f587ff149605099744ab01138166132f，接续完整 Mac 增量并保留 Windows 封装/v3 布局。版本递增为 26.10.902，使 26.10.901 客户端能发现更新；官网清单、双首页和下载配置已切换，历史包保留。本机工作流解除 UI/端口/执行门控，正式提交保留 BYO 权益、独立认证、默认生图 provider、取消/去重。生产请求改存 AppData，旧开发聊天/编排仍受限制；技能/助手/模板库新建入口隐藏，既有数据与工作流数据包交换保留。

安装包 `Bowerbird_26.10.902_x64-setup.exe`：83845914 bytes，SHA-256 `5b64e4951e9093d5e95d4ef9e65afc5d345eb02e630411b1f2d0405a02f6f8d3`。Windows 清单 SHA-256 `8ac12b7689b7cbefd47262e8d9dfbf43e6c88d63e97d492e6e43af4f48f67181`，server.mjs SHA-256 `87f1b4f5e806c3eb848ad087d8eb505355d5d6580167d5b57b693de54faa3086`。原 Windows 公钥保持；665 个构建输入与 canonical 源码冻结值一致，Tauri 对构建副本 Cargo.toml 仅作 CRLF→LF 规范化，内容一致。解包 x64/版本与构建程序一致（仅 NSIS marker），67 个引导/示例/扩展资源一致，安装清登录钩子保留。包内原生生图等待六项检查通过，覆盖成功/错误、过期响应、停止与含中文/引号路径，未初始化真实认证或素材库。完整公网下载大小/哈希、公钥验签、篡改拒绝及签名/哈希文件通过。

验证：Rust **464 passed / 10 ignored**；TypeScript/Vite、DEV=false 和真实 Vite production bundle 三组 Agent 回归通过；五项生产条件原生验证通过（AppData 路径、旧编排拒绝、CLI 会话/隔离/取消、原生等待）。继承补合 Mac 阶段的 11 组专项回归。生产条件全模块初跑有一项开发夹具期待“拒绝图片”，实际先收到“仅开发构建”，随后按正式开放范围筛选原生测试通过；不是放宽编排保护。

现役 `/opt/bowerbird/website-releases/20261009-windows-26.10.902`，回滚至 `/opt/bowerbird/website-releases/20261009-windows-26.10.901`。先上传不可变新包、完整公网验签，再复制现役目录，仅更新 Windows 清单、双首页、server 默认下载地址及 `BOWERBIRD_WINDOWS_DOWNLOAD_URL`；其余环境项保持。候选 4174、正式 4173 及公网通过三通道 GET/HEAD 307/no-store、清单、完整安装包哈希、首页/资源/配置、后台/健康与旧包可达，之后原子切换。Mac 26.10.801 清单 SHA-256 `06f74a3ebf68ed197dd0ceba186ebc33903eaaba8115b082dc5c1ebe35f7db76` 保持，Intel 404；无 Worker/云数据库部署。

证据：本地 `.tmp/release-windows-26.10.902/`（build.log、build-hashes.json、result.json、production-browser.log、agent-production-*.log、native-wait-report.json、public-installer-verified、candidate-report.json、live-report.json、public-report.json、published.json、部署/回滚脚本）；服务器 `/tmp/bowerbird-release-windows-26.10.902/`。未在用户真实素材库执行安装重启、未调用真实模型，真实原生升级/登录重置/素材保留、多屏与付费任务恢复仍待专项验收。

## Mac 26.10.801 构建与 R2 上传（2026-10-08，官网待切换）

源码先存档提交 `08ada63c19b23f715942dcbe0f9f68e3ff971c60`，再构建 Apple Silicon 发布包；本轮不构建 Windows/Intel。内容包含画板工作流、循环/内容交付恢复、工作流数据包交换、会话组图、截图贴图、即梦视频型号/积分及 Codex 退出登录。技能卡片、工作流助手、模板库及右键「存为模板」入口暂隐；数据与既有卡片保留，Codex CLI Agent 测试通道仍受原 debug/dev 边界约束。无新云部署或云数据库迁移；桌面相对旧安装包包含 SQLite `0031`–`0033`。

| 产物 | 大小（bytes） | SHA-256 |
|---|---:|---|
| Bowerbird_26.10.801_aarch64.app.tar.gz | 86,929,378 | 25f070734bb27ea22cf445372f97f6ae9dac4c04f68a174f28a2489cd89140c4 |
| Bowerbird_26.10.801_aarch64-updater-installer.dmg | 87,399,514 | c742cf36a583e990aa9e49b0f5f862b2f2390708f7c3f10c75d0cc13dafc2537 |
| darwin-aarch64.json | 1,045 | 06f74a3ebf68ed197dd0ceba186ebc33903eaaba8115b082dc5c1ebe35f7db76 |

本地验证：Rust **458 passed / 0 failed / 7 ignored**、画板逻辑 **133/133**、TypeScript/Vite、工作流默认隐藏入口/已有技能卡、循环、Codex Agent、退出登录、模板（34）、助手（48）、协议（52）、引用（8）与 Mac 开发签名专项通过。包内版本/arm64、Mac 旧公钥（key id `0b5a2efc4865664f`）、minisign 主/全局签名及篡改拒绝、稳定 `Bowerbird Local Code Signing` 签名通过。DMG 完整性、只读挂载的 Applications → `/Applications`、背景/.DS_Store 及包内应用逐文件一致性通过。未执行真实素材库升级、模型调用、原生旧版安装重启或 Apple 公证。

2026-10-08 完成 R2 上传及公网验证：更新包、DMG 完整下载 SHA-256 与上表一致；版本化清单及签名与本地逐字节一致。首轮 Node fetch 下载核对超时，随后 curl 完整下载成功；未据单次工具结果判断客户端更新性能。安装包可从 R2 直接下载，官网入口与自动更新仍待切换。完整本机报告与脚本在 `.tmp/release-26.10.801/`。

分发沿现役 R2 `mac_package/`，不可变新包与版本化清单 `darwin-aarch64-26.10.801.json` 先上传；官网 `/downloads/updates/darwin-aarch64.json` 与两份首页须另行切换。部署材料在 `.tmp/release-26.10.801/`，候选流程复制现役目录，仅替换 Mac 清单与首页 Mac 版本/链接，保留现役 server/env/Windows 清单，验证后原子切换；保留原目录回滚。**当前官网仍为 26.9.2002，新版官网切换尚未完成**：本机无可用 VPS SSH 登录方式；`apps/cloud/.env.local` 仅 Supabase URL/publishable key，`macOS/.signing/r2.env` 仅 R2 对象存储凭据，均不能用于 VPS 部署。待补充服务器授权后再执行，不能将 R2 上传视作官网已更新。

## 当前基线

最近公网复核：**2026-10-22 15:57:14（北京时间）**。Windows **26.10.2202**；M 系列 Mac **26.10.801**；Intel Mac **26.10.1501**。

| 平台 | channel | 已发布版本 | 更新入口 / 清单 / 签名包 | 尚未完成 |
|---|---|---|---|---|
| Windows x64 | `windows-x86_64` | 26.10.2202 | 307 / 200 / 完整下载与验签通过 | 真实旧版到新版的安装、重启、登录保留和素材保留验收 |
| Apple Silicon（M 系列）Mac | `darwin-aarch64` | 26.10.801 | 307 / 200 / 完整下载与验签通过 | 原生替换与重启验收；Developer ID 签名及 Apple 公证 |
| Intel Mac | `darwin-x86_64` | 26.10.1501 | 307 / 200；完整包/DMG 哈希、旧公钥验签通过 | 原生安装/重启、登录/数据迁移及 Apple 签名/公证验收 |

9 月 21 日官网发布范围只包含 M 系列 Mac；Intel 构建/上传记录保留，不等于通道已发布。不能把 ARM64 包放进 Intel 清单，也不能把 Mac 更新签名当成 Apple 公证。2026-09-18 16:55 官网首页已按用户要求开放 M 系列 Mac 26.9.1802 DMG 下载；Windows 下载同步显示 26.9.1802。后续按用户要求移除首页下载区及 FAQ 的签名、公证及测试版提示，包的技术验收状态仍按本页记录。

**Windows 26.9.18 / 26.9.1802 / 26.10.901 / 26.10.902 / 26.10.903 / 26.10.904 / 26.10.1001 / 26.10.2201 可通过设置发现 26.10.2202；Mac 26.9.1901 及后续已发布版本启动检查可发现 26.10.801；26.9.1802 及更早通过设置手动检查升级。** 已上线的旧客户端需先手动检查或下载安装含启动检测的新包；仅更改服务器清单不会给旧客户端增加启动行为。同版本检查显示“当前已是最新版本”，后续更新须提高实际包版本。

## Windows 26.10.901 发布记录（2026-10-09）

2026-10-09 13:55:48（北京时间）完成公网验收。源码为 dev@45d5652：包含 origin/mac@d537a66 的工作流循环、稳定输入管道、内容交付恢复、本机 Agent 图文/表格及默认生图 provider、截图贴图、会话组图、即梦视频/静态封面，以及本地模板封装、预览和布局复用。Mac 后续 08ada63/d6027fb 的数据包/退出登录及入口暂隐等改动未合入此次 Windows 源码；Mac 发布通道保持 26.10.801。Cargo/Tauri/锁文件版本同步为 26.10.901，桌面 SQLite 沿既有链升级至 0033，不部署 Worker 或云数据库。

安装包 Bowerbird_26.10.901_x64-setup.exe：83821180 bytes，SHA-256 9cc98855bff33ae1f0309aee7c732363772ea6cbcb5a5eae564bc387a3bac896。包、.sig、.sha256 在官网 downloads，Windows 清单及两份首页同步为 26.10.901；清单 SHA-256 998404d7541c2eb58f82d68b0be7085a5cbd4c5e5d53606c3a6fcdb0b3ac85ef。原 Windows 公钥保持，660 个源码/扩展构建输入与 Windows/.work 字节一致；解包 x64 主程序与构建输出一致（仅 NSIS bundle marker 替换），版本及安装清登录钩子保留，67 个引导/示例/扩展资源逐字节核对。完整公网下载大小/哈希、公钥验签、篡改拒绝、签名文件及旧包可达均通过。

完整 Rust 457 passed / 10 ignored、前端逻辑 153/153、模板 34 项、封装 UI、更新 UI、隔离 CLI、真实 NSIS 测试钩子通过。离线视频单测直接调用 CLI，须在临时 APPDATA 中先补齐正常应用启动生成的本版 launcher/DLL；补齐后完整 Rust 测试通过。继承 10 月 7 日 21 组 UI、隐藏 WebView2 截图/快捷键及真实 FFmpeg 短视频验证；本轮不将其扩写为真实库或付费模型验收。

现役目录 /opt/bowerbird/website-releases/20261009-windows-26.10.901；回滚目录 /opt/bowerbird/website-releases/20261008-mac-26.10.801。先上传不可变包并完整公网验签，再复制现役目录，仅更新 Windows 清单、双首页、server.mjs 的 Windows 默认地址及 BOWERBIRD_WINDOWS_DOWNLOAD_URL；其余环境项、Mac 清单/包及官网内容保留。候选服务通过三通道 GET/HEAD 307/no-store、清单、完整包下载、首页/配置/资源、后台/健康及旧包检查后原子切换，正式服务与公网复核通过。server.mjs SHA-256 0fd1128651a014d526243e6e3e20009ca8717195d34b6423b6e01f1aabc581a0；Mac 清单 SHA-256 仍为 06f74a3ebf68ed197dd0ceba186ebc33903eaaba8115b082dc5c1ebe35f7db76，Intel 仍为 404。回滚恢复 Windows 26.9.1803 入口，保留 Mac 26.10.801，不降级已更新客户端。

证据：本地 .tmp/release-windows-26.10.901/（result.json、build-hashes.json、package-build.log、rust-final.log、public-report.json、public-installer-verified、部署/回滚脚本）；服务器 /tmp/bowerbird-release-windows-26.10.901/（哈希及候选/正式报告）。未在用户真实素材库执行安装、重启或升级；Windows 登录重置/素材保留的真实升级副本、混合 DPI/多屏及付费任务恢复仍待专项验收。

## Mac 26.10.801 VPS 发布（2026-10-08）

2026-10-08 11:45:25（北京时间）完成公网验收。接续 Mac 交接 origin/mac@d6027fb：源码先存档 08ada63，再构建并上传 R2。本次不合并 Mac 分支、不重打包，仅将已有 Apple Silicon 26.10.801 同步到官网。新版使用版本化清单 mac_package/darwin-aarch64-26.10.801.json；R2 未版本化 darwin-aarch64.json 仍为 26.9.2002，因此不能仅看该旧清单判断新包是否上传。客户端权威清单仍为官网 downloads/updates/darwin-aarch64.json，现已切换。

| 产物 | 大小（bytes） | SHA-256 |
|---|---:|---|
| Bowerbird_26.10.801_aarch64.app.tar.gz | 86,929,378 | 25f070734bb27ea22cf445372f97f6ae9dac4c04f68a174f28a2489cd89140c4 |
| Bowerbird_26.10.801_aarch64-updater-installer.dmg | 87,399,514 | c742cf36a583e990aa9e49b0f5f862b2f2390708f7c3f10c75d0cc13dafc2537 |
| darwin-aarch64-26.10.801.json | 1,045 | 06f74a3ebf68ed197dd0ceba186ebc33903eaaba8115b082dc5c1ebe35f7db76 |

本轮完整下载更新包与 DMG，哈希及清单与交接记录一致；清单签名与 .sig 一致，原 Mac 公钥验签成功、篡改拒绝；包内 Info.plist 为 26.10.801、Mach-O 为 ARM64，内置旧 Mac 公钥及官网更新入口，未混入 Windows 公钥。按 Mac 构建交接，该包包含工作流、循环/内容交付恢复、数据包交换、会话组图、截图贴图、即梦视频及 Codex 退出登录，桌面迁移到 SQLite 0033；技能卡片、工作流助手、模板库及「存为模板」入口暂隐。构建方记录 Rust 458 passed / 7 ignored 及前端/签名/DMG 验证通过；本轮未重跑源码测试，未操作真实 Mac 素材库或执行安装重启，Apple 公证仍未验收。

现役目录：/opt/bowerbird/website-releases/20261008-mac-26.10.801；回滚目录：/opt/bowerbird/website-releases/20260921-mac-26.9.2002。从现役复制候选，仅替换 Mac 清单与双首页的 Mac 版本/DMG 链接，候选验证后原子切换。server.mjs、环境配置及 Windows 清单逐字节保留；Windows 为 26.9.1803，清单 SHA-256 仍为 f090fa3f7dbf9908c13cad6c58bcfb44e7671a539772f27337898798919ba2fd。Intel 清单仍为 404，没有发布旧 Intel 包。回滚恢复 Mac 26.9.2002 的官网入口，不降级已更新客户端。包继续 R2 直下，旧包与目录保留。

候选、正式服务及公网均通过：三通道 GET/HEAD 307/no-store、Mac 200/no-store 清单、两份首页版本/下载及资源、Windows 清单不变、健康和旧包可达。本次未部署 Worker、云数据库或本地未提交源码。证据：本地 .tmp/release-mac-26.10.801/（artifact-report.json、package-inspection.json、public-report.json、完整产物、部署/回滚脚本），VPS /tmp/bowerbird-release-mac-26.10.801/（候选/正式报告）。Mac 交接里的“缺 SSH、官网待切换”描述至此已由本次发布完成。

## Mac 26.9.2002 发布记录（2026-09-21）

2026-09-21 02:12:31（北京时间）完成公网验收。按用户“部署已有更新”指令核对，R2 最新清单和现成包为 26.9.2002，26.9.2001 更新包 URL 当时为 404；本次直接发布已上传的 2002，不重新构建。Windows/dist 最新仍为已上线 26.9.1803，没有新的 Windows 包，本次 Windows 清单保持。

Mac 发布说明包含钥匙串反复授权修复、视频创作不再依赖本机 FFmpeg、可选向量分类与 Jev 校验、画板/文本卡增强及 Finder/方向键修复。说明中的新卡位置仍为“可视区左上角”，不代表当前 Windows 源码已改回的脑图式落位；工作区尚未打包的画板工作流等也不在本次发布范围。上述客户端行为为上传方发布说明，本轮未做 Mac 原生运行验收。

| 产物 | 大小（bytes） | SHA-256 |
|---|---:|---|
| Bowerbird_26.9.2002_aarch64.app.tar.gz | 86,394,528 | 03ef60428b9118efe7812ea8d3c57dcb255723ae63422c7e9f70dcc8c7b32ee3 |
| Bowerbird_26.9.2002_aarch64-updater-installer.dmg | 86,875,629 | 5fd72b14205ba8600cd0f8f43470d70377c360de96ec7b8ab07ab1ae5b4354df |

完整 R2 下载与上传方哈希一致；清单签名与 .sig 一致，沿用已发布 Mac 公钥验签成功且篡改拒绝。包内 Info.plist 为 26.9.2002、可执行文件 ARM64、旧 Mac 公钥及官网更新入口均存在，Windows 公钥未混入。本次两份大文件下载均在客户端现行 300 秒窗口内完成；不据此撤销既往慢网络超时记录。Apple Developer ID/公证及真实旧版替换、重启、登录/数据保留仍待实机验收。

现役目录：/opt/bowerbird/website-releases/20260921-mac-26.9.2002；回滚目录：/opt/bowerbird/website-releases/20260920-video-lazyload。复制现役站点作为候选，仅替换 Mac 清单与两个首页的 Mac 版本/DMG 链接，保留既有视频懒加载优化。候选验证后原子切换并复核正式服务；server.mjs、环境配置及 Windows 清单逐字节保持。Windows 清单 SHA-256 仍为 f090fa3f7dbf9908c13cad6c58bcfb44e7671a539772f27337898798919ba2fd。回滚恢复 Mac 26.9.1901，不影响 Windows；旧包保留，不降级已升级客户端。

候选、正式和公网验证通过：三通道 GET/HEAD 307/no-store、Mac 26.9.2002 清单 200/no-store、Windows 清单不变、双首页下载及资源、健康、旧包保留。Intel 清单仍为 404。未发布工作区后台、Agent Worker、数据库或桌面未打包改动。证据位于本地 .tmp/release-mac-26.9.2002/（artifact-report.json、package-inspection.json、public-report.json、完整包/DMG、签名及部署/回滚脚本）与服务器 /tmp/bowerbird-release-mac-26.9.2002/（候选和正式报告）。

## Mac 26.9.2002 双架构发布侧核验（2026-09-20/21，已上传 R2 并公网核验，aarch64 后续已发布、Intel 待上线）

Mac **双架构** 26.9.2002 更新包（`darwin-aarch64` + `darwin-x86_64`，后者为 Intel 通道首发）已在本机完成签名构建与发布侧核验：内容为本地分类向量匹配判官（可安装/卸载）+ Jev 可选云端校验 + 画板新卡锚定/视频卡/文本卡表格增强 + 视频免本地 FFmpeg + 两项 mac 修复 + **钥匙串弹窗根治（首个带稳定本地签名身份 `Bowerbird Local Code Signing` 的发布包）**。**26.9.2001 已在上传前被同日第 2 包 26.9.2002 取代**（发布包需纳入钥匙串修复并统一双架构版本；2001 从未上传任何存储，本地产物已删除，其交接目录作废）。原计划自本版起迁移腾讯 COS+CDN（`cdn.bowerbird.cn`），因控制台前置未完成、域名不可达，按用户决策 **26.9.2002 先走 R2 应急首发**（两份清单包 URL 回指 r2.dev；COS 就绪后用 cdn URL 重新生成清单、镜像历史包再各切一次）。**2026-09-21 01:31–01:45 已完成上传与公网核验**：双架构 12 件经 `upload-r2.sh` 上传 R2 `mac_package/`（本地哈希断言通过），公网完整下载哈希、minisign 主/全局签名、双清单公网哈希、四个大文件 HEAD 大小、26.9.18/1802/1901 历史包仍在全部通过。**注意**：当晚 r2.dev 公网下载速度波动大（一次 300 秒仅得 66MB、一次传输中掐断后靠断点续传完成；9/18 基线为 183 秒/86MB）——客户端下载超时为 300 秒，慢路由用户可能触发超时需重试，印证迁 COS+CDN 的必要性。该上传时点官网 aarch64 仍为 26.9.1901、Intel 为 404；随后 aarch64 与首页已完成发布，见上节 2026-09-21 02:12:31 记录，Intel 尚待上线。

| 项 | 值 |
|---|---|
| 更新包（aarch64） | `mac_package/Bowerbird_26.9.2002_aarch64.app.tar.gz`（R2 r2.dev 直下，已上传），86,394,528 bytes，SHA-256 `03ef60428b9118efe7812ea8d3c57dcb255723ae63422c7e9f70dcc8c7b32ee3` |
| 手动 DMG（aarch64） | `Bowerbird_26.9.2002_aarch64-updater-installer.dmg`，86,875,629 bytes，SHA-256 `5fd72b14205ba8600cd0f8f43470d70377c360de96ec7b8ab07ab1ae5b4354df`；未 Developer ID 公证 |
| 更新包（x86_64） | `mac_package/Bowerbird_26.9.2002_x86_64.app.tar.gz`（已上传），86,851,474 bytes，SHA-256 `80f4c2f023e745f4315189f61407b5b9ef987e15143432e0aba46492fd592e9d`；Apple Silicon 本机交叉编译 |
| 手动 DMG（x86_64） | `Bowerbird_26.9.2002_x86_64-updater-installer.dmg`，87,370,482 bytes，SHA-256 `725073a0ef04691155cafe78dcfd599aae1c9a33d6347f6b25fcfa2e5ca5b621`；未 Developer ID 公证 |
| 新清单（待发布） | `darwin-aarch64.json` SHA-256 `2c6b61588a1d7254ade6a4fe4e4f9a6f55ab090ae41fd4867daf87817adba13a`；`darwin-x86_64.json` SHA-256 `16f35772060bb0c124bac84ce74838035a2f665f612e293cab65cd34dfeea7b7`；均 version 26.9.2002、URL 指向 R2 r2.dev `mac_package/` 直下、signature 与各自包 `.sig` 逐字节一致（应急回指 R2 前的 cdn 版清单哈希 `490acc94…`/`32b57b50…` 作废） |
| 公钥 | 与已发布客户端内嵌 Mac 公钥一致（key id `0b5a2efc4865664f`，26.9.18/1802/1901 连续） |

本机已通过（双架构各自）：包内版本 26.9.2002、arm64/x86_64 Mach-O、二进制内嵌 Mac 公钥、`codesign` Authority=`Bowerbird Local Code Signing` 且 `--verify --deep`、DMG `hdiutil verify`、minisign 主签名与全局签名（`minisign-verify` 0.2.5 同构造）、篡改字节拒绝、清单结构/签名/notes 一致。Intel 向量精确匹配包不可用（onnxruntime 1.28.0 无 macOS x86_64 资产），面板显示不支持并回退 VLM 判断；Intel 包未在真实 Intel 机器运行验收（构建机为 Apple Silicon）。核验脚本与交接件在本地 `/tmp/bowerbird-release-26.9.2002/`（SHA256SUMS、verify-minisign.mjs、mac.pubkey.b64、upload-r2.sh、swap-manifest-aarch64.sh、swap-manifest-x86_64.sh；`/tmp/bowerbird-release-26.9.2001/` 已随 2001 作废，勿再执行其脚本）。

历史交接（应急 R2 通道；aarch64 与首页已完成，Intel 待上线）：**①换清单（aarch64）**——服务器 106.55.44.143 以 root 运行 `bash /tmp/bowerbird-release-26.9.2002/swap-manifest-aarch64.sh`（备份现役 `downloads/updates/darwin-aarch64.json` 后按哈希断言 `2c6b6158…` 原子替换并公网复核 307/26.9.2002/no-store/包可达）。**②上线 Intel 通道**——同服务器运行 `bash /tmp/bowerbird-release-26.9.2002/swap-manifest-x86_64.sh`（该通道从未发布：确认无既有清单 → 哈希断言 `16f35772…` → 新建 `downloads/updates/darwin-x86_64.json` → 公网复核 307/200/26.9.2002；回滚 = 删除该文件回到 404）。**③首页**——Mac DMG 按钮为 `https://pub-5e4c00c218cd4682b622cbab5e58563e.r2.dev/mac_package/Bowerbird_26.9.2002_aarch64-updater-installer.dmg`（仓库 `website/index.html` 与 `index-v2.html` 已改，服务器按候选验证→原子切换流程发布）。回滚：把备份清单 rename 回原名 / 删除 Intel 清单。COS+CDN 迁移推迟但方向不变（Cloudflare 声明 r2.dev 仅限开发且有限速）：就绪后用 cdn.bowerbird.cn URL 重新生成双架构清单、镜像历史包、再各自原子切换一次，届时本节哈希作废并另记。本轮未运行真实应用内更新。

## Mac 26.9.1901 发布侧核验（2026-09-19，清单替换已执行）

Mac `darwin-aarch64` 26.9.1901 更新包（mac 同步 dev `3f089bf` + 本地分类误标根治）已上传 R2 并完成发布侧核验；**清单替换已由发布侧执行，2026-09-20 公网复核线上为 26.9.1901**，26.9.1802 客户端经设置手动检查可升级，启动静默检查自本版本起在 Mac 生效。

| 项 | 值 |
|---|---|
| 更新包 | `mac_package/Bowerbird_26.9.1901_aarch64.app.tar.gz`（R2 直下），85,893,526 bytes，SHA-256 `af077004a66804fe9f16c79ecf35828b3acdfd5b00df48c64090b29b5c3ec06f` |
| 手动 DMG | `Bowerbird_26.9.1901_aarch64-updater-installer.dmg`，86,439,465 bytes，SHA-256 `f1d59df9ed63c6c9ff7a7eb15fb922a037e960103e863cf178247cc3af2035bf`；未签名/未公证 |
| 新清单（待发布） | R2 `mac_package/darwin-aarch64.json`，SHA-256 `9211dc7b356a9d0398796a309a48642e590bf67333d8276d0e7b746fe3ed7bc5`；version 26.9.1901，signature 与包 `.sig` 逐字节一致 |
| 公钥 | 与已发布 26.9.1802 客户端内嵌 Mac 公钥一致（key id `0b5a2efc4865664f`） |

已通过：R2 完整下载大小与哈希、minisign 主签名与全局签名（`minisign-verify` 0.2.5 同构造：BLAKE2b-512 摘要 + Ed25519）、篡改字节拒绝、R2 `.sig`/`.sha256`/DMG/清单文件齐全。核验脚本与交接件在本地 `/tmp/bowerbird-release-26.9.1901/`（verify-minisign.mjs、swap-manifest.sh）。

已执行（2026-09-20 确认）：服务器清单替换按 `/tmp/bowerbird-release-26.9.1901/swap-manifest.sh` 交接完成（备份现役 `downloads/updates/darwin-aarch64.json` → 同目录临时文件哈希断言 `9211dc7b…` → rename 原子替换 → 公网复核 307、26.9.1901 与 no-store）；回滚方式为把备份 rename 回原名。后续发布接替见上节「Mac 26.9.2001 发布侧核验」。

## Mac 26.9.1901 发布记录

2026-09-19 23:08:25（北京时间）完成公网验收。用户已将新包、签名和清单上传至 R2；本次将官网 Mac 清单及两份首页的 DMG 链接/版本同步为 26.9.1901。发布说明包含启动检查更新、账号升级直达权益/兑换、仅开放设计师路线，以及本地分类人工示例匹配与重新扫描改进。本轮验证发布产物及链路，未在 Mac 原生执行这些功能。

| 产物 | 大小（bytes） | SHA-256 |
|---|---:|---|
| Bowerbird_26.9.1901_aarch64.app.tar.gz | 85,893,526 | af077004a66804fe9f16c79ecf35828b3acdfd5b00df48c64090b29b5c3ec06f |
| Bowerbird_26.9.1901_aarch64-updater-installer.dmg | 86,439,465 | f1d59df9ed63c6c9ff7a7eb15fb922a037e960103e863cf178247cc3af2035bf |

两个文件继续由 R2 mac_package/ 托管；本次未新增官网大文件镜像，旧镜像仍保留。已核对完整下载与上传方 SHA-256、清单签名与 .sig 一致、旧 Mac 公钥验签和篡改拒绝；包内 Info.plist 为 26.9.1901、可执行文件为 ARM64，嵌入原 Mac 公钥及官网更新入口，未混入 Windows 公钥。官网服务器独立完整下载更新包的哈希一致。本机首次更新包下载在 300 秒达到超时，收到 65,238,528 bytes 后续传完成；当前客户端下载超时仍为 300 秒，慢网络下载失败重试的风险仍在，不能据验签通过声称所有网络均可一次更新成功。

现役目录：/opt/bowerbird/website-releases/20260919-mac-26.9.1901；回滚目录：/opt/bowerbird/website-releases/20260918-26.9.1803。从现役站点复制候选，仅替换 Mac 清单和两个 HTML 的三处 Mac 版本引用，候选验收后原子切换。server.mjs、环境配置和 Windows 清单逐字节保持；Windows 清单 SHA-256 为 f090fa3f7dbf9908c13cad6c58bcfb44e7671a539772f27337898798919ba2fd。未部署工作区其他官网、桌面、Worker 或数据库修改。回滚会将 Mac 检查与首页恢复至 26.9.1802，不影响 Windows 26.9.1803，亦不会降级已升级客户端。

候选、正式服务及公网 GET/HEAD、307/no-store、Mac 200 清单、首页链接/静态资源、健康、Windows 清单不变和旧包保留验证通过。Intel 清单仍为 404。本轮 git fetch origin mac 仍停留 13c7280，该分支旧文档不能作为新版构建证据；版本、公钥和签名以实际产物核验为准，Mac 同事仍需补齐 26.9.1901 源码提交/构建记录，以及旧版替换、重启、启动提示和数据保留实机验收。Apple 签名/公证本轮未复验，不把 updater 验签当成公证。

本地证据：.tmp/release-mac-26.9.1901/ 的 artifact-report.json、package-inspection.json、public-report.json、清单、签名、包、部署/回滚与验证脚本；服务器交接目录：/tmp/bowerbird-release-mac-26.9.1901/，包含候选与正式验证报告。首次候选检查将健康端点正常的 204 误期望为 200，修正为接受 HTTP 成功状态后通过；失败发生在生产切换前。

## Windows 26.9.1803 发布记录

2026-09-18 23:57:06（北京时间）完成公网验收。包含启动时静默检查/可跳过新版提醒、仅开放设计师路线、应用内账号管理与兑换入口及官网链接修正。旧客户端先通过设置检查并升级一次，之后每次启动自动检查；发现更新仍由用户决定下载、安装和重启。

安装包 Bowerbird_26.9.1803_x64-setup.exe：83175110 bytes，SHA-256 f5477cdefaa4d224f8c734ea46af2c7fe7cfb3f81eddae8f27f8d83135670f46。包、.sig、.sha256 在官网 downloads；Windows 清单和双首页下载同步为 26.9.1803。沿用原 Windows 更新公钥，完整公网下载哈希、公钥验签/篡改拒绝、529 个构建输入、43 个引导资源和安装清登录钩子核对通过；未执行真实旧版到新版安装。Mac 的清单字节与 26.9.1802 基线一致，SHA-256 22c88a3808f2b420a5963c00cf53c0b2e575aaadff9db9d9073b4a037672ba05，须另在 Mac 上构建签名新版本。

当前现役目录为 /opt/bowerbird/website-releases/20260918-26.9.1803，回滚目录为 /opt/bowerbird/website-releases/20260918-26.9.1802-download-copy。server.mjs SHA-256 3e88d4d1827db435462cf74d388fab40d2cfddea2fd0bca2b25d7b13e74e6940。生产环境仅调整 BOWERBIRD_WINDOWS_DOWNLOAD_URL，其余配置保留；候选验证后原子切换，旧包继续保留。整体回滚会恢复 Windows 26.9.1802 的清单和首页，Mac 不受影响。

本地证据：.tmp/release-20260918-1803/ 下 result.json、public-report.json、build.log、deploy.log、verify.mjs、deploy.sh、rollback.sh；服务器脚本、哈希及候选/正式报告在 /tmp/bowerbird-release-20260918-1803/。本轮没有更新 Worker 或数据库，原生升级、Mac 公证与 Intel 验收边界保持。

## Windows 26.9.1802 构建与交付

2026-09-18 完成第二版 Windows x64 签名安装包，包含设计师引导 7.1 与文案调整。产物为 Windows/dist/Bowerbird_26.9.1802_x64-setup.exe（83177187 bytes，SHA-256 97d75f3007115cf71b8dc4a2a674e5e47531ebb55f7a43fff23ccebe25383c79），同目录提供 .sig、.sha256 与 windows-x86_64.json。签名复用现有 Windows 密钥；内置公钥验签、篡改拒绝、解包版本/x64、43 个引导资源和 528 个源码输入校验通过，证据在 .tmp/package-20260918-2/。

该包当日已按下方历史发布记录上线，当时双端官网清单均为 26.9.1802。构建与发布是独立步骤；本次仍未执行用户环境安装或原生升级。

## 给 Mac 同事：26.9.18 首次上线分歧的解决方法与统一口径

- “Mac 当时不能更新”属实，原因是包和版本清单尚未发布；“现役 `server.mjs` 没有更新路由”与服务器进程、回环请求及公网 GET 证据不符。12:47 的服务已含三个平台入口，Mac 分支 `add14dd` 的“端点未部署”记录已过时。
- 反馈地址中的大写 `/API/` 会 404，正式路径为小写 `/api/`；`jdarwin-x86_64` 如为实际请求内容，则多了一个 `j`。原来的 HEAD 请求也会 404；本次已修复 HEAD，使其与 GET 一样返回 307。未取得同事原始完整命令，不把某一种请求方式认定为唯一原因。
- 检查应分开记录“入口首跳”“跟随跳转后的清单”“清单中的包”。Mac 当时是首跳 307、清单 404；不能只看 `curl -L` 的最终 404 就断言缺路由。
- 已核验用户上传的 ARM64 包、公钥、签名和哈希，并发布官网清单。Mac 下载地址改为用户提供的 R2 文件，官网留镜像；Windows 包和清单不变。官网并发下载 Mac 包曾超过 300 秒，R2 最终完整下载约 183 秒；这是本次测量，不是速度保证。
- **交接共识：共享官网入口和协议，按平台保留各自更新公钥、架构及不可变包；以现役部署和公网结果确认上线，不以任一分支文档推断生产。** 每次交接写明版本、channel、包 URL、签名、SHA-256、部署目录及尚未验收项。后续 Mac 分支同步本页入口，删除或标注其旧“未部署”结论，不用旧 `server.mjs` 覆盖现役 HEAD 修复。
- 网络、哈希、验签通过只代表发布链路通过；双方都应补做原生升级验收。Mac 接续重点是 Intel 构建、Apple 签名/公证及旧版到新版替换重启，不再重复补已上线的路由。

## 客户端行为与代码入口

**后台下载（2026-11-22，源码待发布）。** 应用初始化后自动检查一次，间隔五分钟检查，窗口聚焦和网络恢复沿用同一时间限制。「设置 → 系统设置」显示当前版本，也可手动检查。发现新版即开始下载，启动、下载和验签完成均无自动弹窗。下载或验签失败后保留原图标入口，同版本可在面板里选择「重新下载」。检查失败保留最近结果，手动检查失败显示原因。

**顶栏与更新面板。** 检测到新版时，Bcoin 左侧显示更新图标。下载时，圆环按已下载字节和包大小绘制。包大小未知时显示活动圆弧，并遵循减少动态效果设置。点击圆环可打开「设置 → 系统设置」。11 月 23 日源码中，下载和验签通过后，蓝色图标直接执行「安装并重启」，与系统设置内的安装按钮共用同一入口。

检查和下载状态保存在当前进程。关闭设置后继续下载，重新启动应用时重新检查。检查超时 30 秒、下载超时 300 秒。Tauri updater 使用客户端内置公钥验签，网络传输结束后仍须等待验签结果。

**交付边界。** 此功能位于 Windows 和 Mac 的共享前端。两个平台各自在包含此变更的签名包发布后启用，并分别验收原生安装和重启。

2026-11-22 隔离 Chromium 使用模拟 IPC 验证启动／轮询／手动检查触发下载、验签前禁止安装、失败重试、任务和画板保存保护、手动安装与重启，以及深浅色和窄窗口的顶栏状态。桌面 TypeScript 与 Vite 生产构建通过。原生安装和重启待签名包验收。

安装前检查所有已打开项目的工作流、本机生成会话及原生任务队列。有进行中的本地生成时弹窗说明可能无法取回，默认聚焦「取消」。取消后任务继续运行，选择「安装并重启」才继续。仅有 Cloud 任务时直接安装。安装前须完成素材整理并保存画板，保存期间新启动的本地生成也会触发确认。Windows 使用 passive NSIS，安装器启动后应用退出，由安装器重新启动；其他桌面平台安装返回后调用 relaunch，失败时提示手动重启。

Windows 26.10.904 已发布并区分更新与重装：应用内 `/UPDATE` 保留登录，普通手动安装/重装才重置 Bowerbird 账号、权益缓存及独立 CLI 登录；旧版更新到 26.10.904 时按新包的保留规则执行，见本页顶部发布说明。素材、项目、settings 和独立 CLI 历史保留，不操作系统 CLI 登录。Mac 清单的发布说明称保留登录，但本轮未实测，不将此文案视作凭据保留验收。

| 入口 | 用途 |
|---|---|
| [appUpdater.ts](../apps/desktop/src/lib/appUpdater.ts) | 更新状态、超时、下载/安装/重启 |
| [AppUpdateCard.tsx](../apps/desktop/src/components/AppUpdateCard.tsx) | 系统设置中的版本、下载与安装入口 |
| [AppUpdateMonitor.tsx](../apps/desktop/src/components/AppUpdateMonitor.tsx)、[App.tsx](../apps/desktop/src/App.tsx) | 初始化后检查、定时后台检查及本地生成安装确认框 |
| [SidebarAccount.tsx](../apps/desktop/src/components/SidebarAccount.tsx) | 顶栏进度圆环、安装图标和更新面板入口 |
| [tauri.conf.json](../apps/desktop/src-tauri/tauri.conf.json) | 共享版本、入口模板、Windows 更新公钥、签名产物开关 |
| `apps/desktop/src-tauri/tauri.macos.conf.json`（Mac 分支） | Mac 独立更新公钥覆盖；26.9.1802 核验来源 `origin/mac:13c7280`，公钥与已发布旧版一致 |
| [server.mjs](../website/server.mjs) | 三平台 GET/HEAD 跳转、清单 no-store |
| [Windows/build.ps1](../Windows/build.ps1)、[Windows/update-manifest.mjs](../Windows/update-manifest.mjs) | Windows 构建、签名与清单生成 |
| `macOS/update-manifest.mjs`（Mac 分支） | `.app.tar.gz` 的架构与版本清单生成 |

Mac 专属文件当前不在 dev 工作树；应从 Mac 分支接续，不能因 dev 缺少文件而重建或替换 Mac 密钥。

## 入口、存储与清单协议

客户端模板：`https://bowerbird.cn/api/desktop-update/{{target}}-{{arch}}`。

| channel | 默认清单 | 可选 HTTPS 环境覆盖 |
|---|---|---|
| `windows-x86_64` | `/downloads/updates/windows-x86_64.json` | `BOWERBIRD_WINDOWS_UPDATE_MANIFEST_URL` |
| `darwin-aarch64` | `/downloads/updates/darwin-aarch64.json` | `BOWERBIRD_DARWIN_AARCH64_UPDATE_MANIFEST_URL` |
| `darwin-x86_64` | `/downloads/updates/darwin-x86_64.json` | `BOWERBIRD_DARWIN_X86_64_UPDATE_MANIFEST_URL` |

上述相对路径均在 `https://bowerbird.cn`。入口 GET/HEAD 返回 307 和 `Cache-Control: no-store`，清单同样禁止缓存。未支持的 channel 返回 204；已配置通道缺清单仍是错误，不伪装为“最新版本”。路径大小写敏感。

清单包含 `version`、`notes`、`pub_date`、`platforms[channel].url` 和 `platforms[channel].signature`。`signature` 是 `.sig` 文件的文本内容，不是签名文件 URL。包必须是带版本及架构的不可变 HTTPS 文件，不能覆盖已发布的同名包。

- Windows 当前包：[Bowerbird_26.10.901_x64-setup.exe](https://bowerbird.cn/downloads/Bowerbird_26.10.901_x64-setup.exe)。官网手动下载和更新清单已同步，后续仍须分别发布及核验。
- Mac 当前更新包：[R2 ARM64 .app.tar.gz](https://pub-5e4c00c218cd4682b622cbab5e58563e.r2.dev/mac_package/Bowerbird_26.10.801_aarch64.app.tar.gz)。这是线上清单的实际下载地址，必须持续保留；R2 的 `mac_package/` 目录首页不提供可靠文件列表，核验具体文件 URL。
- Mac 旧版官网镜像（26.9.1802）：[ARM64 .app.tar.gz](https://bowerbird.cn/downloads/Bowerbird_26.9.1802_aarch64.app.tar.gz)，同目录提供 `.sig`；各版本 SHA-256 见发布记录。
- Mac 当前首页手动安装包：[26.10.801 ARM64 DMG](https://pub-5e4c00c218cd4682b622cbab5e58563e.r2.dev/mac_package/Bowerbird_26.10.801_aarch64-updater-installer.dmg)，本轮未复验 Apple 签名与公证；DMG 不作为 updater 安装包。
- Mac COS+CDN 迁移方向保留，26.9.2002 因前置未就绪仍走 R2 应急分发；历史 R2 包持续保留，详见下方分发协议。
- Mac 旧版手动初装测试包（26.9.18，之后可应用内升级）：[ARM64 DMG](https://bowerbird.cn/downloads/Bowerbird_26.9.18_aarch64-updater-installer.dmg)。DMG 不作为 updater 安装包。

## 密钥与发布流程

2026-09-18 用户确认同日第二版使用 `26.9.1802`，表示“9 月 18 日第 2 版”。Cargo/Tauri 使用三段版本号，不使用 `26.9.18.2`；后续同月版本须保持数值递增，例如次日首版为 `26.9.1901`，不能退回 `26.9.19`。平台独立清单按各自实际构建版本发布。

Windows 私钥在被 Git 忽略的 `Windows/.signing/updater.key`；同目录 `updater.key.dpapi` 是当前 Windows 账号加密的本地备份，不替代异地备份。Mac 私钥由 Mac 构建机维护，记录位置为 `macOS/.signing/updater.key`，与 Windows 独立。已发布客户端固定信任对应公钥，后续发版复用同一私钥；密钥轮换必须另做兼容迁移，不能临时重新生成。

构建使用 `TAURI_SIGNING_PRIVATE_KEY`（路径或内容）及可选 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。Windows 脚本优先读环境变量，否则读取本机私钥；直接执行 Tauri 构建也须提供私钥。私钥不提交 Git、不上传下载目录、不打进安装包。

1. 同步提升 `apps/desktop/src-tauri/Cargo.toml` 和 `tauri.conf.json` 的版本，确保高于该通道已发布版本。需要时同步锁文件中的包版本。同一天再次发布也需提高 patch，不覆盖旧包。
2. Windows 执行 `Windows/build.ps1`，可传 `-ReleaseNotesFile`，产出 `.exe`、`.exe.sig`、`windows-x86_64.json`。默认包地址在官网 downloads。
3. Mac 在对应架构构建 `.app.tar.gz` 及 `.sig`，另生成手动安装 DMG；确认包内架构、公钥和版本。Apple 签名/公证与 updater 签名是两条独立要求。
4. 先上传包、签名和哈希文件，验证目标 URL 的完整下载、大小、SHA-256、公钥验签及篡改拒绝。签名针对包字节，更换托管 URL 不重签同一包，但须再次验证下载内容。
5. 用清单生成器指定实际 HTTPS 下载 URL，随后原子发布清单。Windows 调用参数为 `<installer> <https-url> <manifest-output> [notes-file]`；Mac 为 `<app.tar.gz> <aarch64|x86_64> <https-url> <manifest-output> [notes-file]`。工具只检查清单与签名格式，不能替代完整包验签。
6. 变更路由时先验证候选服务，再原子切换官网目录；仅变更清单时先备份，在同目录写临时文件后重命名替换。保留旧包、旧清单和回滚目录。
7. 公网分别验收入口、清单和包，最后在隔离机器执行真实旧版到新版升级，核对重启、数据及平台登录行为，再记录验收范围。

## 26.9.1802 双端发布记录

2026-09-18 16:41:42（北京时间）完成公网验收。Windows 来源 dev `138beb3`，Mac 构建与交接记录见 origin/mac `13c7280`（包版本提交 `cc45eef`）；两端均包含设计师引导文案与第 7.1 步。

| 平台 | 包大小 | SHA-256 | 下载位置 |
|---|---:|---|---|
| Windows x64 | 83,177,187 | `97d75f3007115cf71b8dc4a2a674e5e47531ebb55f7a43fff23ccebe25383c79` | 官网 downloads，首页按钮同步更新 |
| M 系列 Mac | 85,891,597 | `70696d89fbdc9a2794038ebb68c739c4eb142e62f89253830b45ab6846d40be5` | R2 mac_package 直下；官网 downloads 保留同字节镜像 |

本次双端更新发布目录：`/opt/bowerbird/website-releases/20260918-26.9.1802`（随后首页下载补齐的现役目录见下节）。更新通道回滚目录：`/opt/bowerbird/website-releases/20260918-mac-updater-published`，其中两端清单均为 26.9.18。旧包保留；回滚发布入口不会自动降级已经升级的客户端。本次双端发布时服务代码未改，环境配置只更新 `BOWERBIRD_WINDOWS_DOWNLOAD_URL`。

本次核验时 R2 共用 `darwin-aarch64.json` 仍指向 26.9.18，发布侧用 26.9.1802 的实际签名重新生成官网清单；客户端仍以官网清单为检查来源。先上传并核对两端包，再验证候选服务并原子切换目录，同时发布两个通道，未将仅改文件名或清单视为完成升版。

验证通过：两端公网 GET/HEAD、no-store 清单、完整下载哈希及客户端公钥验签/篡改拒绝；旧新公钥一致；Mac 包内 ARM64、26.9.1802、官网入口和 Mac 公钥；Windows 包内版本/x64 沿用构建交付证据；候选/正式服务、首页下载配置、官网/后台健康及旧包保留。Intel 未发布、Mac 公证和双端实际安装重启仍待验收。

证据在本地 `.tmp/release-26.9.1802/`，包括 `deploy.sh`、`rollback.sh`、`SHA256SUMS`、`deploy.log`、`package-inspection.json`、`public-report.json` 及公网清单；服务器交接目录为 `/tmp/bowerbird-release-26.9.1802/`。Windows 构建证据继续见 `.tmp/package-20260918-2/`。临时证据不入 Git，关键发布值以本节为准。

## 26.9.1802 官网首页下载补齐

2026-09-18 16:55（北京时间）按用户要求上线。核验时两端更新清单和 Windows 动态下载地址已为 26.9.1802，但首页 Windows 静态备用链接仍为 26.8.7，Mac 按钮禁用并写着“即将推出”。本次修正两份首页及服务端 Windows 默认地址，展示双端版本，开放 M 系列 DMG 直下，同步平台说明；Mac 明确标注未签名、未公证测试版，Intel 暂未提供。

Mac DMG 来源为 `origin/mac:13c7280` 所记构建产物，R2 完整下载 **86,425,875 bytes**，SHA-256 `3ba05d84f3d523ee526b831b149e79e22ebeaf4777bbbbffa784fd0d4d2b70d3` 与构建记录一致。未重新构建或覆盖包，更新清单、签名包及服务环境配置保持原样。

首页下载补齐时的发布目录：`/opt/bowerbird/website-releases/20260918-26.9.1802-downloads`。本次首页变更回滚目录：`/opt/bowerbird/website-releases/20260918-26.9.1802`，回退后应用内更新仍为 26.9.1802，但首页 Mac 下载入口会撤回。候选验证通过后原子切换官网符号链接并重启 `bowerbird-website.service`；失败自动回滚。

同日按用户反馈移除两份首页下载区和 FAQ 中的“未签名、未公证测试版”文案，保留版本、M 系列说明及下载地址。该次文案发布目录为 `/opt/bowerbird/website-releases/20260918-26.9.1802-download-copy`，本次文案回滚目录为 `/opt/bowerbird/website-releases/20260918-26.9.1802-downloads`。候选、正式服务及公网双首页检查通过；包、清单及环境配置未变。证据位于 `.tmp/website-download-copy/` 与服务器 `/tmp/bowerbird-website-download-copy/`。

验证：官网更新接口回归、候选与正式服务的双首页链接/版本、两端清单及完整包哈希、旧包保留、首页/后台/健康检查通过；公网双首页链接与两份手动安装包 HEAD 200/大小通过，Mac DMG 完整公网哈希通过。未做原生安装或 Apple 公证。部署脚本、验证脚本及日志在本地 `.tmp/website-download-1802/`，服务器副本在 `/tmp/bowerbird-website-download-1802/`。

## 26.9.18 历史发布与回滚证据


26.9.18 发布时，`/opt/bowerbird/website` 指向 `/opt/bowerbird/website-releases/20260918-mac-updater-published`；当前现役目录以本文最新发布记录为准。服务为 `bowerbird-website.service`，监听 `127.0.0.1:4173`，候选验证端口为 4174。两次发布的 `server.mjs` 内容相同，SHA-256 为 `d2a31c19f07993640a12238430c896f5008d03d6db7135ee253d4d1732882003`。

| 文件 | 字节数 | SHA-256 |
|---|---:|---|
| `Bowerbird_26.9.18_x64-setup.exe` | 83,178,026 | `f7da5237d1d8d75cab5363769c9c3f76795fe0f725525e0046a74abd9ee5a781` |
| `Bowerbird_26.9.18_aarch64.app.tar.gz` | 85,891,464 | `e7d51d75be739a3ff121a51694350b2b807056c33439b1e2bf23a7da9f7c3d91` |
| `Bowerbird_26.9.18_aarch64-updater-installer.dmg` | 86,425,997 | `1504d411b2f3fe48a85c3e74057bf6696f57d64d04773a2166b0b84b13f35f3d` |

最终 `darwin-aarch64.json` SHA-256：`445da23c66621d67ad03c516ea06febeb4f6f08ebc56308434fbb1c14daf8063`。Mac 清单初次指向官网镜像，最终原子改为 R2；环境配置、Windows 包和清单保持不变。公网最终完整下载 Windows 约 190 秒、Mac R2 约 183 秒，均小于本次客户端 300 秒超时；性能随网络变化。

部署顺序及历史目录：

| 阶段 | 发布目录（均位于 `/opt/bowerbird/website-releases/`） | 当时状态 |
|---|---|---|
| Windows 首发 | `20260918-app-updater-v2` | Windows 包、清单上线；当时回滚到 `20260914-code-admin` |
| 合入 Mac 路由 | `20260918-mac-update-channels` | 来源 `origin/mac:8534144`；两个 Mac 清单当时仍缺失 |
| 本次最终发布 | `20260918-mac-updater-published` | Windows 与 ARM64 清单/包可用，HEAD 修复，Intel 仍待发布 |

26.9.18 发布当时的回滚目标为 `20260918-mac-update-channels`。回退到该历史目录会同时撤回 HEAD 修复和 Mac 清单/镜像，不可将其误报为 Mac 仍可用；Windows 原有发布继续保留。当前版本应使用最新发布记录指定的回滚目标；若只需回退 Mac 的下载 URL，可从对应备份恢复清单，无需回退整个服务。

本地证据：`.tmp/mac-updater-publish/` 下的 `deploy.sh`、`rollback.sh`、`deploy.log`、`prepared.json`、`public-report.json`、`package-inspection.json`、`result.json` 和 `report.md`。服务器交接副本在 `/tmp/bowerbird-mac-updater-publish/`，包括最终报告、脚本、`SHA256SUMS` 和 `darwin-aarch64-before-r2.json`。这些临时目录不入 Git、可能被清理，本页保留可复查的关键值；清理前需另存发布证据。

之前的 Windows 发布证据在 `.tmp/app-updater-release/`，Mac 路由部署证据在 `.tmp/mac-website-20260918/`，分歧请求矩阵在 `.tmp/updater-dual-audit/`。首次 Windows 候选因 Node 18 不支持 `--env-file` 在切换前停止，后改兼容环境加载器；后续部署沿用该加载方式，避免照抄新 Node 参数。

## 复测命令与验收边界

下列 curl 命令使用 `curl`；Windows PowerShell 可改为 `curl.exe`，避免旧版别名差异。

```sh
# 首跳：应为 307；不要用最终 404 推断首跳结果
curl -sS -D - https://bowerbird.cn/api/desktop-update/darwin-aarch64
# HEAD 已修复，应同为 307
curl -sSI https://bowerbird.cn/api/desktop-update/darwin-aarch64
# 跟随跳转：应得到 version=26.9.1901、Mac channel 及 R2 包 URL（26.9.2001 发布后以其为准）
curl -fsSL https://bowerbird.cn/api/desktop-update/darwin-aarch64
# Windows 清单应为 200；Intel 在未发布前仍为 404
curl -fsSL https://bowerbird.cn/api/desktop-update/windows-x86_64
```

本地回归：

```sh
node --check website/server.mjs
node website/scripts/app-updater.test.mjs
pnpm --filter @bowerbird/desktop test:app-updater
```

已验收：候选/正式服务及公网 GET/HEAD、禁止缓存清单、完整包哈希、双端公钥验签/篡改拒绝、ARM64 包内版本和公钥、官网/后台/健康接口及旧 Windows 下载；UI 合成 IPC 覆盖离线/最新/新版本、进度、关闭重开、重复操作、签名失败、重试、任务/保存保护及安装/重启失败。

未验收：两端原生旧版到新版的实际安装替换与重启；Windows 本次真实升级的登录重置/素材保留；Mac 本次真实升级的登录保留、Developer ID 签名/公证和干净机器验收；Intel 全流程。不要把构建成功、HEAD 200、UI 合成 IPC 或 minisign 验签扩写为完整实机验收。


### ComfyUI 安装源接入（2026-10-23，未发布桌面版本）

10:16:15（北京时间）官网现役改为 `/opt/bowerbird/website-releases/20261023-comfy-tos`，回滚 `20261023-tos-distribution`；仅新增账号网关的 ComfyUI 下载授权 POST 路由，三平台更新版本、清单、签名、首页及包保持。新 Edge 签发固定 TOS 私有对象临时 GET URL，桌面安装器源码已切源并支持续签/断点续传，Pro／Studio 与测试账号可用；既有公开包仍为旧安装器，须随新客户端发布才能生效。资源与授权验证、Secrets 刷新版本号及线上 Pro 验收边界见 [本机 H3](COMFYUI-LOCAL-VIDEO.md)。

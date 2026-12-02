# Google Colab 云端算力

## 现状与门控结论

| 提交 | 已确认状态 |
|---|---|
| `2a27b8b9` | 桌面 Google OAuth、Colab 运行时、SSH 桥接、ComfyUI 引导与 H3 图片／视频接入已合入 `dev`。 |
| `8fc7d15b` | 官网隐私政策与服务条款已合入 `dev` 并上线。 |
| `d582c33e` | 在线测试账号门控与固定修订的 Hugging Face 模型源已合入 `dev`，前端 `COLAB_COMPUTE_ENABLED = true`。 |

新任务仅面向通过在线权益核验、且桌面 OAuth 配置有效的测试账号。其他账号隐藏 Colab 新任务入口，原生拒绝发起授权、分配运行时或提交新任务。原账号已有实例时，仍可按归属回执恢复或释放实例。[公共复用入口](REUSE-INDEX.md)

## 源码入口地图

| 层 | 入口与职责 |
|---|---|
| 桌面 UI | H3 图片卡、视频卡及底部创作框（Composer）共用 `ComfyEnvironmentControl`，从同一个环境设置入口切换算力、查看引导进度及管理运行时。[ComfyVideoCard.tsx](../apps/desktop/src/components/ComfyVideoCard.tsx) |
| 前端状态与命令 | 环境状态按当前账号共享，`colabAccountEligible()` 检查登录、权益归属、测试账号标记和 `fresh` 状态。Colab 选择与新任务还受 `COLAB_COMPUTE_ENABLED` 和原生 `enabled` 约束。命令封装负责调用 Tauri 并传递 `computeTarget`。[featureFlags.ts](../apps/desktop/src/lib/featureFlags.ts) · [comfyEnvironmentState.ts](../apps/desktop/src/lib/comfyEnvironmentState.ts) · [comfyVideo.ts](../apps/desktop/src/lib/comfyVideo.ts) |
| Rust 授权与 API | `colab_auth.rs` 负责桌面 PKCE S256、环回回调和系统凭据库。`colab_api.rs` 封装订阅、规格查询、分配、轮询与释放。[colab_auth.rs](../apps/desktop/src-tauri/src/commands/colab_auth.rs) · [colab_api.rs](../apps/desktop/src-tauri/src/commands/colab_api.rs) |
| Rust 生命周期与任务 | `colab_runtime.rs` 管理账号门控、GPU 选择、实例归属、空闲回收和重启恢复。H3 图片和视频提交时固定算力来源与实例，恢复沿用原账号和实例。[colab_runtime.rs](../apps/desktop/src-tauri/src/commands/colab_runtime.rs) · [entitlement.rs](../apps/desktop/src-tauri/src/cloud/entitlement.rs) · [h3_image.rs](../apps/desktop/src-tauri/src/codex/h3_image.rs) · [comfy_video.rs](../apps/desktop/src-tauri/src/commands/comfy_video.rs) |
| Rust 桥接与引导 | 桥接从同实例 Jupyter 获取主机公钥，建立 SSH-over-WSS 并提供受限的本机 ComfyUI 代理。引导层固定 ComfyUI 0.45.0，按 H3 模式构造权重清单并读取引导进度。[colab_bridge.rs](../apps/desktop/src-tauri/src/commands/colab_bridge.rs) · [colab_bootstrap.rs](../apps/desktop/src-tauri/src/commands/colab_bootstrap.rs) · [comfy_setup.rs](../apps/desktop/src-tauri/src/commands/comfy_setup.rs) |
| Python 运行时引导 | `guest.py` 检查硬件与磁盘，下载并校验权重，启动仅监听环回的 ComfyUI，记录引导进度。[guest.py](../apps/desktop/src-tauri/src/commands/colab_bootstrap/guest.py) |
| 官网静态法律页 | 两页及共用样式位于 `website/`。`server.mjs` 提供 `/privacy`、`/terms` 路由，`vite.config.js` 声明两个页面构建入口。[隐私政策源码](../website/privacy/index.html) · [服务条款源码](../website/terms/index.html) · [legal.css](../website/legal.css) · [server.mjs](../website/server.mjs) · [vite.config.js](../website/vite.config.js) |

## 安全与权限边界

- Google OAuth 申请 `https://www.googleapis.com/auth/colaboratory`。刷新令牌保存在系统钥匙串 `com.bowerbird.desktop.colab`，条目按 Bowerbird `user_id` 隔离。访问令牌与桥接鉴权由原生持有。[OAuth 与凭据](../apps/desktop/src-tauri/src/commands/colab_auth.rs)
- 原生通过 `EntitlementService::is_online_verified_test_account` 校验当前账号在线获取且仍为 `Fresh` 的权益，要求 `entitlement.is_test_account` 为真，并核对 OAuth 配置。新任务须经过此校验，禁止绕过在线测试资格检查。[权益校验](../apps/desktop/src-tauri/src/cloud/entitlement.rs) · [原生准入](../apps/desktop/src-tauri/src/commands/colab_runtime.rs)
- 通道 B 的 SSH-over-WSS 仅将 `direct-tcpip` 转发至 Colab 实例的 `127.0.0.1:8188`。本机环回代理只开放既定的 ComfyUI 路由，请求须携带当前桥接会话的原生鉴权头。[SSH 转发](../apps/desktop/src-tauri/src/commands/colab_bridge/transport.rs) · [本机代理](../apps/desktop/src-tauri/src/commands/colab_bridge/proxy.rs)
- 应用数据目录的 `colab-runtime-owner.json` 只记录 Bowerbird 用户、实例 ID、请求 ID 和规格。重启及更新安装前尝试释放，重启后读取留存回执，在原账号和原 OAuth 配置下对原实例恢复或清理，确认释放后移除回执。[运行时归属与回收](../apps/desktop/src-tauri/src/commands/colab_runtime.rs)

## 固定模型源与加速重定向

Colab 权重由 `comfy_setup::colab_model_sources` 按模式选取，固定到以下 Hugging Face commit revision。[模型清单与下载源](../apps/desktop/src-tauri/src/commands/comfy_setup.rs)

| 用途 | 供应仓库与修订 |
|---|---|
| H3 图片 | `Comfy-Org/MiniMax-H3-Image@0bb149f51e3156ed4b90dd45d5620346bfe1df8f` |
| H3 视频 | `Comfy-Org/MiniMax-H3@4b53a35191437de05370da548e59aeabe2a5a09a` |
| H3 视频 Turbo 加速 LoRA | `lightx2v/Minimax-h3-Turbo@a29e57d195f80ead07c89f89e55ecf2911e893c5` |

`guest.py` 中的 `ModelRedirect` 解析相对或绝对 `Location`，逐跳校验 HTTPS 白名单并限制跳数。每次重定向重新构造 GET 请求，避免转发原请求鉴权头。下载写入临时 `.part`，校验大小与 SHA-256 后原子入缓存。失败路径关闭并删除暂存文件，解决中断后残留不完整权重的问题。[下载实现](../apps/desktop/src-tauri/src/commands/colab_bootstrap/guest.py) · [下载回归](../apps/desktop/src-tauri/src/commands/colab_bootstrap/test_guest.py)

## 官网法律页线上回执

2026-12-02 两页已上线，匿名 HTTPS GET 均返回 `200`。页面运营主体为猫九条科技有限公司，联系邮箱为 `support@bowerbird.cn`。[隐私政策](https://bowerbird.cn/privacy) · [服务条款](https://bowerbird.cn/terms)

| 项目 | 路径或命令 |
|---|---|
| 线上部署目录 | `/opt/bowerbird/website-releases/20261202-colab-legal-pages` |
| 回滚目录 | `/opt/bowerbird/website-releases/20261202-windows-26.12.202` |
| 回滚命令 | `sudo bash /tmp/bowerbird-colab-legal-20261202/rollback.sh` |

## Phase 0 历史归档

实机探针与脱敏验收记录当前保存在外部工作树 `colab-phase0`，记录入口为该工作树的 `dev-doc/colab-phase0-review/ACCEPTANCE.md`。历史记录涵盖通道 B、无权重 ComfyUI 闭环、CPU 跨到期验证及 GPU 容量观察。计划用独立历史标签 `archive/colab-phase0` 保存这些材料，归档范围独立于 `dev`。本地与 `origin` 当前均未找到该标签。

## 后续外部阻塞项（Track C）

1. 由真实测试用户在桌面实机完成端到端烟雾测试，核对 Google 授权、Colab GPU 分配、H3 引导与生成、恢复和释放。真实 H3 权重下载与推理须先确认实际执行地域及使用主体适用的模型许可。
2. 提交 Google Cloud OAuth 审核，使用已上线的隐私政策与服务条款，并提供 Google 授权和 Colab 使用流程的演示视频。
3. 确认正式全量开放的客户端与原生准入开关，以及 Colab 配额策略。

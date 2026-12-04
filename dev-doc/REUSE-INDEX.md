# 公共复用入口速查

仅收录**跨模块复用的公共 UI 壳、桌面基础能力、本机命令与云端基础设施**。业务规则与协议见 [PROJECT.md](../PROJECT.md#按领域查阅) 对应专项文档；使用前以当前源码和调用方为准。新增真正跨模块的公共入口时在此补一行，不复制专项正文或日期流水。

## 桌面 UI 公共壳（`apps/desktop/src`）

| 能力 | 公共入口 | 边界 |
|---|---|---|
| 主题变量与按钮类 | `styles.css`（`--bb-*`、`.app-button-*`）、`components/IndustrialTheme.css`、`lib/theme.ts` | 视觉顺序与色值以 [UI-DESIGN-SPEC.md](UI-DESIGN-SPEC.md) 为准；画布 HUD／菜单由 `IndustrialCanvas.css`／`IndustrialMenus.css` 负责 |
| 模态弹窗与确认框 | `components/ModalShell.tsx`、`components/ConfirmDialog.tsx` | 管遮罩、焦环、Esc 与 `preventClose`；简单确认用 `ConfirmDialog` |
| 单选下拉 | `components/TacticalSelect.tsx` | 普通字符串单选；生成模型与比例另用 `components/creation/ProviderSelect.tsx`、`RatioSelect.tsx` |
| 右键菜单与动作子菜单 | `components/ContextMenu.tsx`（`ContextMenu`／`ContextSubmenu`／`DeleteSubmenu`）、`lib/contextMenuOwnership.ts` | 边缘定位、互斥与焦点恢复；素材业务菜单统一走 `components/AssetContextMenu.tsx` + `lib/assetContextMenu.ts`；文本原生右键由 `lib/textContextMenu.ts` 保护 |
| 局部弹层 Portal | `lib/portalTarget.tsx`（`PortalTargetContext`／`usePortalTarget`） | `ModalShell`、`ContextMenu`、`ModelSelect` 已接入；`TacticalSelect`／`RatioSelect` 仍挂 body |
| 悬浮滚动条 | `components/OverlayScrollbars.tsx`、`components/CollectionScrollArea.tsx`（`OverlayScrollArea`） | `main.tsx` 已全局启用；需要独立 viewport／`scrollRef` 时用 `OverlayScrollArea` |
| 面板边缘把手与浮层 | `components/PanelEdgeHandle.tsx`、`components/SourceBrowserPopover.tsx` | 宿主管理宽度与状态，不共用业务状态 |
| 媒体卡片、多选与悬浮动效 | `components/FileMediaCard.tsx`、`components/CatalogAssetCard.tsx`、`components/LibrarySelectionMark.tsx`、`components/MediaHoverMark.tsx`、`components/DocumentCardPreview.tsx` | 含同会话组图（`GenerationGroupControls`、`CanvasConversationImages`）；缩略图不可充当原件交付 |
| 视频／音频播放与裁剪 | `components/VideoPlayer.tsx`、`components/LibraryVideoPreview.tsx`、`components/VideoHoverPreview.tsx`、`components/AudioWaveform.tsx`、`components/AudioDetailPlayer.tsx` | 音视频时间轴裁剪共享 `MediaTrimTimeline`；音频使用全局单播放器 |
| 创作框与富文本文档 | `components/creation/useCreationEditor.ts`（ProseMirror）、`components/TextPlateEditor.tsx`（Plate）、`lib/documentComposer.ts` | 两种编辑模型按用途共存，跨模型必须经 `documentComposer` 显式转换 |
| H3 运行环境切换与状态同步 | `components/ComfyVideoCard.tsx`（`ComfyEnvironmentControl`）、`lib/comfyEnvironmentState.ts`、`lib/comfyVideo.ts` | H3 图片卡、视频卡和底部创作框（Composer）共用。Colab 切换与新任务需同时满足 `COLAB_COMPUTE_ENABLED`、`colabAccountEligible()` 与原生 `enabled`。[Colab 专项](COLAB-COMPUTE.md) |
| 对话／模型选择与待答 | `components/creation/ChatProviderSelect.tsx`、`CodexModelSelect.tsx`、`components/AgentCardQuestion.tsx`、`components/ChatPaidConfirmation.tsx`、`components/BcoinAmount.tsx` | 共用于创作框、Agent 卡片与对话详情；能力快照走 `lib/chatCapabilities.ts` |
| 画板端口与收纳工具组 | `components/CanvasConnectionHandle.tsx`、`components/CanvasToolGroup.tsx`、`components/JobProgressText.tsx` | 自动连接规则归 `lib/workflowAutoConnect.ts`，持久化归 `lib/canvasWorkflowRuntime.ts` |
| 图片标注与截图绘制核心 | `components/AnnotationTools.tsx`、`lib/annotation.ts`、`lib/useAnnotationDrawing.ts`、`lib/useAnnotationCanvas.ts` | 完整入口与两宿主边界见 [ANNOTATION.md](ANNOTATION.md) |

## 桌面状态与业务工具（`apps/desktop/src`）

| 能力 | 公共入口 | 边界 |
|---|---|---|
| 全局项目与生成状态 | `store.ts`（`useStore`）、`lib/types.ts`、`lib/api.ts` | 有 store action 时优先经 action 调用，避免组件重复状态编排 |
| 素材分栏与会话缓存 | `lib/libraryPane.tsx`、`lib/localFileMode.ts`、`lib/catalogCache.ts`、`lib/useCatalogRevision.ts` | 区分 `browseProjectId`（浏览）与 `projectId`（创作目标）；打开／回焦只读索引 |
| 素材选择与标签批量写入 | `lib/catalogSelection.ts`（`selectCatalogItem`）、`components/AssetTagPicker.tsx`（`BatchAssetTagDialog`） | 标签／全部视图用 Asset ID，连接目录用 entry ID，不可混用 |
| 拖入、粘贴与跨应用外拖 | `lib/mediaImport.ts`、`lib/clipboardMedia.ts`、`lib/dragPayload.ts`、`lib/externalDrag.ts`、`lib/useLibraryDragHold.ts` | 画板结构复制另走 `lib/canvasClipboard.ts`；外拖先登记 `dragPayload` 身份 |
| 画板持久队列、撤销与性能 | `lib/orderedWriteJournal.ts`、`components/canvas/useCanvasPersistence.ts`、`useCanvasUndo.ts`、`lib/useCanvasFrame.ts`、`lib/useMediaVisibility.ts` | 离开项目前经 `lib/projectCanvasCallbacks.ts` 等待 FIFO 保存完成 |
| 兼容显示、色板与输入法防误提 | `lib/useCompatibleImagePath.ts`、`lib/assetColors.ts`（`parseColors`）、`lib/useImeGuard.ts`、`lib/settingsQueue.ts`、`lib/userError.ts` | 展示路径不替代原件路径；中文输入法组合态统一过 `useImeGuard` |
| 视频模式校验与生成可用性 | `lib/videoGeneration.ts`、`lib/generationAvailability.ts` | 前端校验不替代 Rust／服务端门控；对话状态走 `lib/localChatStore.ts` |
| 视频处理组件准备 | `lib/mediaTools.ts`（`ensureMediaTools`／`requireMediaTools`） | 已接入的视频／音频操作通过公共入口等待下载，App 全局弹窗显示真实进度；重试成功后续跑，取消后中止 |

## 本机 Rust、媒体与 Provider（`apps/desktop/src-tauri/src`）

| 能力 | 公共入口 | 边界 |
|---|---|---|
| 生成与理解 Provider | `codex/mod.rs`（`GenProvider`／`resolve_gen_provider`）、`codex/understand.rs`（`UnderstandProvider`） | 免费仅 Cloud，本机 CLI 受 `FeaturePolicy` 门控；本机 CLI 用独立凭据 |
| 生成任务队列与恢复 | `core/task_queue.rs`（`GenJob`）、`core/generation_worker.rs`、`codex/progress.rs` | 未知上游结果不自动重发；Agent Run 有独立租约不塞入 `GenJob` |
| 原件解析、入库与安全删除 | `core/external_files.rs`（`resolve_asset_original`）、`core/ingest.rs`、`core/file_intake.rs`、`core/folder_connections.rs`（`preview_asset_originals`／`trash_asset_original`）、`core/volume_identity.rs`、`core/missing_originals.rs` | 物理删除走系统回收站确认协议；断联可见性由 `core/material_catalog.rs` 统一过滤 |
| 媒体探测、缩略图与 FFmpeg | `media/probe.rs`、`media/thumb.rs`、`media/tools.rs`（`resolve`／`command`／`background_command`） | 禁止裸写字符串 `ffmpeg`/`ffprobe` 绕过统一探测与 Windows 无窗处理。后台媒体任务可用 `background_command`，在 Windows 无窗、低于正常优先级启动，其他平台沿用 `command`。 |
| H.264 编码 | `media/encode.rs`（`h264_args`／`H264Profile`） | 按 FFmpeg 路径复用编码器探测结果，按导出、裁剪、参考片段或代理规格生成参数 |
| 托管 FFmpeg 安装 | `commands/ffmpeg_setup.rs`（`media_tools_status`／`media_tools_ensure`／`media_tools_cancel`） | Windows x64 按需安装固定的 LGPL shared 构建，下载、校验、自检完成后由 `media/tools.rs` 解析 |
| 文本／办公原件与以文搜图 | `core/text_documents.rs`、`core/office_documents.rs`、`commands/semantic_search.rs`、`core/semantic_search/` | 仅传 asset ID；语义索引校准与模型门槛见 `core/semantic_search/model/README.md` |
| 对话建卡与播放线受控工具 | `commands/local_chat.rs`、`core/local_chat_cards.rs`、`commands/local_chat_sequence.rs` | 共享工具定义见 `apps/cloud/supabase/functions/_shared/chat-card-tool.json` 与 `chat-video-sequence-tools.json` |
| 本机 Cloud 通信与权益 | `cloud/client.rs`、`cloud/auth.rs`（`send_authorized`）、`cloud/entitlement.rs`、`cloud/policy.rs` | 闭集路由与官网共用 `website/cloud-routes.json`，未知接口不得直连 |
| 本机托管安装与下载 | `commands/local_install.rs`、`commands/install_download.rs` | H3 与配音安装器共用磁盘预检、Range 下载、校验与取消 |
| Colab 桌面算力 | `commands/colab_auth.rs`、`commands/colab_api.rs`、`commands/colab_runtime.rs`、`commands/colab_bridge.rs`、`commands/colab_bootstrap.rs` | 在线核验 `entitlement.is_test_account` 并要求有效 OAuth 配置。`com.bowerbird.desktop.colab` 钥匙串按 `user_id` 隔离。通道 B（SSH-over-WSS）仅转发运行时的 `127.0.0.1:8188`。重启后从 `colab-runtime-owner.json` 恢复实例归属。[Colab 专项](COLAB-COMPUTE.md#安全与权限边界) |

## 云端 Edge、Worker 与官网

| 能力 | 公共入口 | 边界 |
|---|---|---|
| Edge 鉴权、限流与脱敏错误 | `apps/cloud/supabase/functions/_shared/auth.ts`、`errors.ts`、`limits.ts`、`feature-policy.ts` | `safeLog` 禁止输出正文与凭据；`admin` 不替代业务归属校验 |
| Bcoin 预授权与微信支付 | `apps/cloud/supabase/functions/_shared/billing.ts`、`wechatpay.ts`、`wechatpay-service.ts`、`wechatpay-bill.ts` | 异步任务各自持有结算状态机，不得在 catch 中盲目退款 |
| Worker 消费与受控工具网关 | `apps/agent-worker/src/control-plane/control-transport.ts`、`apps/agent-worker/src/harness/scoped-tool-gateway.ts`、`apps/agent-worker/src/harness/adaptive-tool-gateway.ts`、`apps/agent-worker/src/kernel/durable-tool-dispatcher.ts` | 禁止使用模型自报 `callId` 执行副作用；契约见 [UNIFIED-AGENT-HARNESS-PLAN.md](UNIFIED-AGENT-HARNESS-PLAN.md) |
| 官网 Cloud／支付反向代理 | `website/account-proxy.mjs`、`website/cloud-proxy.mjs`、`website/payment-proxy.mjs` | 固定路由白名单，不携带 service key，支付通知原样透传 |
| 扩展采集与只读代码 MCP | `apps/extension/collection-utils.js`、`apps/desktop/src-tauri/src/collect/video_blob.rs`、`apps/code-reader-mcp/core.mjs` | 扩展按能力协商上传视频；MCP 保持只读脱敏快照 |

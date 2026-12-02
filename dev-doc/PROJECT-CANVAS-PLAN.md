# Bowerbird「项目即画板」开发专项计划

## 画板视频播放线

按 P 进入播放线工具。第一次点击视频素材或视频生成卡选择起点，第二次点击创建第一段连接，后续点击逐段追加。Esc 或画板内右键结束绘制。选择工具下，鼠标悬停、键盘聚焦或触屏轻点一条线，可插入桥接或断开。右键线身直接断开。两侧保留自己的卡片坐标、裁剪和备选，孤卡可从画板重新连接。

底部磁吸播放条按槽位顺序投影。将素材拖至连线中间可插入镜头。全局画板撤销记录每次成功的编辑，恢复时校验项目及涉及的序列状态；用户在任一侧作出的后续编辑可阻止整笔恢复。

## 2026-11-30 起的画板控件行为

- 项目标题旁可撤销和重做，右上角提供吸附对齐和缩放。左侧工具组悬停展开后，短击外层按钮启用当前工具并收起菜单。长按 240ms 后可滑选或松开再点选。
- 中键拖动画板，原位单击中键后可用滚轮围绕指针缩放。再次单击中键、按 Esc、点击其他位置、打开浮层、切换项目、失焦或持续 2 秒无缩放时退出。卡片内部滚动沿用原规则。
- 项目始终打开无限画板。旧库的视图模式和时间线范围字段继续兼容读写，恢复时忽略这两项，视口、选择、线程和执行记录仍按原契约处理。历史归档线程继续按原规则隐藏，归档和恢复入口随视图退役。下文原规划和旧验收中的视图切换与操作记录保留作历史参考。

## Windows 26.11.2102 重项目打开排查

改前从 Windows 26.11.2102 发布源码 `9205eba1` 构建独立 Tauri 开发窗口。改前、改后从同一份 SQLite 在线备份各复制资料，走正式项目卡入口。WebView2 DevTools Performance（CDP）同时记录渲染线程任务、帧、原生调用往返时间和 Windows 窗口状态。隔离宿主使用独立窗口资料，不加载用户账号或原库媒体。所有初始化、会话与画板写入使用本机副本。

| SQLite 项目规模 | 同一输入副本 |
|---|---:|
| 画板节点总数、隐藏节点、提示词节点 | 599 / 176 / 228 |
| 画板边数 | 523 |
| 工作流 JSON 大小、工作流节点、保存运行记录 | 567,330 字节 / 84 / 226 |
| 开发窗口实测画板、工作流 IPC 返回值 | 1,159,527 / 567,360 字节 |

浏览器采样中，`LibraryFloatingControls.fit` 是最长任务的主要栈帧，`canvasPromptReferences` 出现在约 95ms 的画板提交中。Windows 未响应与渲染线程长任务是两种独立指标。对照拦截原生素材请求后，Windows 仍报告未响应。打开时的同步本机对话摘要读取曾耗时 1.76–2.64 秒，期间新开 WAL 连接的查询也无法及时返回到 WebView2。启动历史任务恢复会写入画板投影并持有同一个 SQLite 写连接，原生同步读取可让窗口线程在等待该连接时停住。

- 前端 `CanvasWorkspace.tsx`、`creativeCanvas.ts` 按快照与目标边建立索引，只在已挂载的提示词卡需要显示引用时查询。 `canvasNodePayload.ts` 提供按节点的解析缓存，供 `canvasConversationCards.ts`、`canvasSessionOutputs.ts`、`creativeCanvas.ts` 共用。
- `canvasWorkflowRuntime.ts` 共享不可变加载快照。中断恢复复制运行和需要更新的步骤，保持原请求身份。初始化历史完成集合按精确轮次计算，多个发条使用同一个会话索引。 `canvas-session-completion-trigger.test.mjs` 核验快照冻结时恢复为等待、原请求继续保留。
- `CanvasWorkspace.tsx` 优先挂载当前视口，轻卡每批 24–48 张，纯重卡每批 4–8 张，提交超过 16ms 时收紧下一批。首批绘制后页面可操作，近处继续优先补齐。每批按帧提交，调度重新启动时从已绘制集合接续。关闭的素材栏首次展开时才挂载。 `LibraryFloatingControls.tsx` 暂停隐藏或禁用素材栏的布局测量。
- 原生 `projects.rs`、`project_canvas.rs`、`canvas_workflow.rs` 的打开调用走阻塞线程池。作用域确认、初始化和最近打开时间合并到 `core/project_canvas.rs` 的一个事务。画板、工作流、`library.rs` 精确素材读取和 `local_chat.rs` 对话摘要使用独立只读 WAL 连接。对话正文和开发态 `agent_z.rs` CLI 检查也退出窗口线程。

实测 IPC 低于 5 MB。最长渲染任务的采样没有定位到单张表格或富文本卡超过 200ms。既有持久化格式、路由版本、端口坐标和任务恢复协议沿用。

| 同项目 Windows 开发窗口指标 | 发布源码基线 | 最终候选 |
|---|---:|---:|
| 加载提示 | 17–21ms | 15ms |
| 首屏可操作 | 5.28–5.29 秒 | 3.59 秒 |
| 最大 Long Task | 151–170ms，主要栈为素材栏 `fit` | 126ms，其中 Layout 103ms |
| 最长帧间隔 | 167–264ms | 196ms |
| Windows 未响应采样 | 178 / 243（第二次基线） | 0 / 205 |
| 屏外补齐 | 两次基线 30 秒观察窗内尚未完成 | 22.41 秒，完成后再观察 2.5 秒 |
| 加载期间返回主页 | 2.14 秒 | 110ms |

两次基线的最长帧有波动。重项目候选的帧峰值位于两次基线之间，最大 Long Task 降低。候选继续等待的主要部分是原生作用域和画板快照读取，后台补齐期间窗口保持响应。比较副本改前、改后的节点、隐藏节点、提示词、边数与工作流正文大小一致。

最终 1,002 卡合成 WebView2 回归为 134–178ms 首屏可操作、48–57ms 最长帧间隔、126ms 挂载中返回，`getScreenCTM()` 调用为零。相关 47 项前端单测、工作流会话完成及不可变恢复专项、素材栏专项和全量 TypeScript 检查通过。 `canvas-library-visibility-ui.test.mjs` 的测试定位使用当前「全部素材」标签。旧完整工作流浏览器夹具未完成。最终开发 EXE 已以正常开发配置构建，原生项目画板与工作流测试分别通过 48 和 43 项。Windows SDK 清单只补入隔离单元测试副本。

本地留存基线与最终 Performance 轨迹和 CPU Profiles（`apps/desktop/.tmp/heavy-project-open/` 的 `baseline`、`baseline-repeat`、`candidate-final-commit`）。验证覆盖真实索引副本和开发窗口，本轮发布包及原库媒体解码还未验收。

### SQLite 锁竞争补修

读写连接和独立只读连接均显式设置 `busy_timeout=5000`，固定当前 rusqlite 0.32.1 已采用的等待时间。项目最近打开时间由原生 `set_active_project` 的作用域事务记录，前端应用快照后不再发送 `project_canvas_touch`。

Windows 原生测试验证写连接和只读连接均报告 5,000 ms 超时设置。隔离 WAL 数据库持独占锁时，零等待对照返回 `SQLITE_BUSY`，按正常配置打开的只读查询在锁释放后成功返回。原生项目作用域测试确认最近打开时间更新且已保存的画板内容和时间戳一致。

补修后单独运行 1,002 卡 WebView2 回归。加载反馈 40–63 ms，首屏可操作 152–191 ms，最长帧间隔 57–70 ms，挂载期间返回 141 ms。打开时的 `project_canvas_touch` 和 `getScreenCTM()` 调用均为零。上表的重项目原生采样沿用补修前的最终候选。

## 2026-11-21：项目打开与首屏响应

项目打开沿用保存冲刷、原生项目作用域和路由版本。重项目先绘制「正在打开项目」，再应用读取结果。画板数据完整恢复到内存，按已保存视口及连线范围分帧挂载卡片。等待期间可通过顶部「返回主页」离开。首屏可操作后，屏外卡片在输入空闲时逐步挂载，移到视口附近时优先挂载，已挂载的编辑器继续保留。切项、返回或重试作废旧批次和待处理回调，原生迟到读取按原路由版本拒绝。保存格式、项目身份和草稿恢复顺序沿用现有协议。

端口几何使用实时画布缩放、卡片内坐标和共享的帧队列，按卡片追踪延迟挂载、尺寸变化和子控件替换。生成的绝对 SVG 路径从命令计算保守边界，其余路径沿用原生测量。屏外卡片跳过可延迟的子树布局。首屏绘制避免为工作流端口同步读取 `getScreenCTM()`。

固定 1002 张合成卡片和 668 条工作流连线，保存缩放 20%，从真实项目目录点击。以下为各环境三次采样，帧间隔涵盖打开至首屏可操作后 350ms。

| 环境 | 改造前到首个含工作流卡的帧 | 改造后加载反馈 | 改造后首屏可操作 | 改造后最长帧间隔 | 挂载中返回 |
|---|---:|---:|---:|---:|---:|
| 隔离 Chrome | 1.97–2.50 秒 | 75–99ms | 827–917ms | 114–119ms | 231ms |
| 隔离 Windows WebView2 | 2.84–2.94 秒 | 77–98ms | 898–1047ms | 103–123ms | 252ms |

隔离测试同时覆盖空项目、24 卡、300 卡、读库等待时返回、切到另一项目、旧快照迟到、重新打开、退出保存失败时保留已恢复的画板、保存相机与图关系、首屏单元格连线对齐，以及平移到未挂载卡片。千卡场景的 SVG 变换读取为零。专项从 `apps/desktop` 运行 `node scripts/project-open-performance-ui.test.mjs`，加 `--webview2` 使用 Windows 隔离宿主，报告保存在 `.tmp/project-open-performance/`。夹具使用 Vite 和模拟 IPC，首屏可操作时间与全画板挂载完成时间不同，也未测真实 SQLite、媒体解码、安装包或 macOS WKWebView。

端口几何、内容卡媒体、300 卡布局与混合拖动、Windows WebView2 千卡平移缩放、首页导航记忆均通过。`home-navigation-ui` 的素材多选菜单等待在冻结的修改前源码和当前源码均超时。旧 `creative-canvas` 源码抽取夹具有相同 10 项失败，涉及静态定位和测试替身，修改前后对照后未将它们计入通过项。

另一次隔离 WebView2 采样持续到屏外卡片全部挂载。首屏 1083ms 可操作，空闲补齐在点击后 13.91 秒结束，补齐期间最长帧间隔 183ms。用户平移至未挂载卡片时走优先挂载路径，专项另有交互断言。

Gemini 独立复审核对了 2026-11-21T07:38:50.417Z 的 2577 文件快照，静态覆盖检查无未解决核心依赖。工程源码候选 **Go**。正式安装包仍需真实库、签名升级及目标平台实测。[复审对话](https://gemini.google.com/u/1/app/e77502e4195e75c8?pageId=none)

### 开发版真实项目复测（2026-11-21）

在 423 个可见画板节点、523 条连线、84 个工作流节点、保存缩放约 133% 的真实项目索引副本上，WebView2 采样发现屏外补齐期间的长帧。相同画板快照共用按项目、生成任务和轮次建立的结果索引。内容卡在行或媒体尺寸变化时测量，只对此类变化更新表格高度。空闲期屏外挂载每批最多 12 张。

点击项目卡时即显示加载状态。原生作用域完成后读取画板，取消过时的挂载请求，去除重复确保画板的调用，视觉规范继续后台刷新。本地回归覆盖原生作用域延迟时的加载反馈、读取期间返回、迟到快照隔离、首屏保存视口、屏外卡片优先挂载和退出保存失败。

最终 1002 卡合成 WebView2 回归三次首屏可操作为 769–922ms，最长帧间隔 105–122ms，挂载中返回为 213ms。Windows 开发窗口已通过真实项目打开和返回的操作验证。TypeScript 检查及 37 项路由、内容卡基础和会话结果单测通过。旧内容卡浏览器专项在冻结对照和本轮源码均于会话输出端口等待处超时。

真实索引副本最终单次采样中，加载提示 10ms 出现，约 4.2 秒首屏可操作。打开到首屏后的 7.5 秒内，最长帧间隔 133ms，首屏就绪后的最长帧间隔 100ms。前序副本采样的长帧达到 200–233ms。副本使用独立 WebView2 及旧一日的调试宿主，未挂载原库媒体，打开总耗时受启动后台任务影响。该测量与合成 IPC 场景分开记录。
本次脱敏源码快照已生成，Gemini 内置浏览器连接超时，新的独立复审待完成。

## 2026-11-17：无限画布的连续交互与松手延迟

悬停直接切换对应素材的端口；框选只在选中集合改变时更新 React；常规拖动只移动选中卡、附属标题与端口，并更新相连曲线。抬高卡片和松手还原也局限在本次选择。遇到循环框、未知路径、分组身份或拓扑变化，沿用完整布局。保存、取消、撤销和切换项目仍使用原几何与写入队列。

大画布保留真实编辑控件；按视口及缓冲区跳过屏外卡片和曲线绘制，曲线按自身包围盒判定。相机直接移动画布和网格，停止拖轮后只通知媒体清晰度、局部缩放装饰及延迟保存。没有导航截图替换界面，也不需要等相机停稳再点卡片。

| 固定场景（每项 48 帧） | 帧间隔中位数：改动前 → 后 | P95：改动前 → 后 |
|---|---:|---:|
| Chrome，300 卡：跨素材悬停 | 33.4 → 18.0 ms | 50.1 → 18.1 ms |
| Chrome，300 卡：空白框选 | 66.8 → 17.9 ms | 83.5 → 18.1 ms |
| Chrome，300 卡：素材、内容卡、工作流多选拖动 | 66.7 → 17.9 ms | 83.6 → 18.0 ms |
| Windows WebView2，1,002 卡、668 线：全貌平移 | 150.1 → 18.0 ms | 300.1 → 36.0 ms |
| 同一全貌：指针定点缩放 | 1,133.4 → 18.0 ms | 1,283.4 → 52.6 ms |

全貌起始缩放 20%，实测视口内 180 张卡。全貌平移／缩放结束后继续采样至少 450 ms，最慢帧分别是 18.1／35.5 ms。千卡混合拖动的 48 个移动样本最慢 18.1 ms。这个拖动指标不涵盖首次打开项目、鼠标按下前的选中操作或松手后的写库。密集缩放仍会掉帧。

原始计数与源码指纹：[300 卡之前](performance/canvas-navigation-2026-11-17/chrome-300-before.json)／[之后](performance/canvas-navigation-2026-11-17/chrome-300-after.json)；[千卡相机优化前](performance/canvas-navigation-2026-11-17/webview2-1002-camera-before.json)／[之后](performance/canvas-navigation-2026-11-17/webview2-1002-after.json)。两组分别在同一浏览器和夹具内比较；千卡对照起点已经包含本轮基础拖动优化。测试使用真实桌面前端、Vite 和模拟 IPC，记录动画回调间隔，不等价于安装包的物理输入到显示延迟。未对竞品、macOS WKWebView 或真实重媒体项目做同条件横测。[复现与几何回归](../apps/desktop/scripts/fixtures/canvas-interaction-performance/README.md)。

## 2026-11-03：素材库创作与任务回看

- `LibraryComposer` 复用 `CreativeComposer`／`CreationBoard`，在实际发送前冻结项目、输入及引用；主屏草稿独立持久化。`prepare_library_generation_project` 以唯一 `system:quick-generation` 身份事务创建或复用默认项目，不改变当前工作区范围，不以显示名称识别系统项目。
- 普通生成及 Agent 完成通知复用原导航；通知捕获原轮次位置，后续续轮不会改变旧通知目标。近期任务投影既有生成、Agent、对话与 H3 状态；全局协调器只观察原运行时，不重放生成。H3 完成须保存完成后才提醒，工作流定位核验实际线程归属。
- 源码接入、测试入口、红绿记录与未验收范围见 [本次行动记录](../project_logs/2026-11-03-library-generation.md)。产品交互决策以 PROJECT.md 为准；前后端需配套重建，不代表安装包已经发布。

## 2026-10-31：生成失败重试保留同一会话

- `retryLastGenTurn` 统一复用原 job、conversation、project、thread，保留失败轮并创建新 turnKey；无 provider session 的首轮重试可在原 job 内启动 provider。GenerationPanel 的错误按钮及首轮失败重试图标共用续轮路径，历史轮重试针对实际选中的轮。运行中拒绝重复提交；成功结果的显式版本分支保持原行为。
- 画板仍保留每轮独立执行投影，但按同一会话显示一张卡；同秒生成的节点以 job 的轮次顺序修正排序，避免随机 UUID 让卡片锚点或最新状态反转。任务中心／项目状态／失败提醒按最后轮判断，旧错误不污染重试成功后的状态。
- 历史读取结合 `generation_meta` 与已有 `generation_diagnostics`，只补 `failed` 且有 turnKey 的诊断，成功产物优先、同轮去重；无 session 首轮、终态及运行中重启均可恢复失败历史。`GenJobSummary.turns` 供启动补齐，迟到列表只补历史及缺失元数据，不覆盖新轮和实时状态。未增加数据库表或迁移，也不重放模型请求。
- 失败诊断返回 `references_resolved`，区分 validation／reference_resolution 前的显式输入与 preflight 后完整输入；未冻结时继续后端合并，已知空列表也精确保留。已解析引用按路径匹配原节点身份、自动补图填 null；首轮展示优先自身参考图。Cloud 视频当前轮仍取回原任务，历史失败轮的取回入口禁用，避免错误操作最新轮。
- 验证：新增断言先复现无 session 重试新建 job；最终前端逻辑 **51 passed**、Rust generation 专项 **55 passed**、TypeScript 检查与真实组件 Chromium 点击回归通过。UI 覆盖无 session 首轮／连续失败／两个重试入口、同卡原位置、历史保留、成功提醒清除及历史 Cloud 视频零恢复调用；后端临时库覆盖重开恢复、诊断去重、未知任务排除、参考图合并边界及运行中摘要只读。测试入口 `scripts/generation-retry-session-ui.test.mjs`，截图 `apps/desktop/.tmp/retry-session/`；日志 `.tmp/retry-session-*.log`、`.tmp/retry-history-rust-final.log` 与 `apps/desktop/.tmp/retry-session-ui.log`。
- 仅修改源码，未打包发布或操作真实任务；前后端需配套加载。已由旧实现拆成不同 job 的记录不批量合并，原历史与素材保持。

## 2026-10-30：画布交互与连线计算优化

用户确认处理高频整层更新、拖动与连线的重复计算。保持交互与持久化契约，改动位于前端，未打包发布。

- 平移、滚轮缩放只按帧写相机 transform／网格／倍率读数；松手或停止滚轮 120ms 后同步 React。实时坐标用于命中、路由保存与缩放后立即调整卡片大小；内容格媒体迟到加载也读取实时倍率。
- 节点、混合多选与框选按帧合并最新位置，同时记录手势是否曾越过拖动阈值。pointerup 同步处理最后坐标；cancel／Escape 丢弃待处理帧并恢复原位置。仅移动涉及的素材／图节点／工作流集合，避免无变化的数组更新。
- 吸附目标每次手势预排序；工作流卡片 ResizeObserver 和松手重测使动态高度失效。素材悬停改成线性最高层命中，保留相同层级的原顺序。内容格缓存画布矩形，布局／滚动时失效，落格时强制测量并实时检查隐藏、锁定与层级。
- 工作流组件稳定 props、按字段订阅 store，草稿线及发条光标只局部写 DOM。连接端口按卡片局部坐标索引，卡片移动时加上新位置即可；行列布局、内部滚动、同名端口 DOM 替换会更新缓存。移除 graphNodes／zoom 每变动一次便强制第二轮整层渲染。

固定 300 张混合卡片（100 素材、100 内容、100 工作流）、200 条输入线；48 个合成输入分成四批，每批等待实际动画帧。React 自身已合并部分提交，输入次数不能直接当作重绘次数。前后原始计数见 [before.json](performance/canvas-interaction-2026-10-30/before.json)、[after.json](performance/canvas-interaction-2026-10-30/after.json)。本测试衡量重复工作量，不宣称原生 FPS 或真实项目响应时间。

| 输入期间的指标 | 改动前 | 改动后 |
|---|---:|---:|
| 平移：Workspace／Workflow 整层提交 | 4／4 | 0／0 |
| 混合多选拖动：Workflow 求值／提交 | 55／8 | 4／4 |
| 混合多选拖动：全局节点查询 | 5,500 | 0 |
| 混合多选拖动：端口矩形读取 | 5,500 | 0 |

计数窗口只覆盖连续输入，手势开始、结束／保存及初次测量不在其中。专项另验证 30 次无关 store 更新、60 次草稿线移动、60 次发条移动、30 次等价位置调用，均没有工作流整层提交；视觉终点仍到达最后输入坐标。

验收入口：从 `apps/desktop` 运行 `test:canvas:snap`、`test:canvas:interaction`。新增断言覆盖 2,500 次吸附路径随机对照、内容格缓存失效、端口尺寸／替换、草稿线／发条局部更新、最终落点／撤销／取消、缩放指针锚点及路由刷新屏障。TypeScript 与独立 Vite 构建通过；既有吸附、素材分组、创作模式框选、混合工作流选择、输入管线及内容媒体回归通过。

旧 `canvas-wire-selection-ui.test.mjs` 的 HUD 颜色断言、`canvas-session-output.test.mjs` 的旧会话应隐藏断言，在本次修改前冻结源码上同样失败，未把它们记作通过，也未修改原断言。原生 Windows 大项目的持续拖动体验仍待实机验收。

## 2026-10-30：画布媒体按需加载与分级预览

用户确认优先解决图片／视频较多时变慢。本次保持卡片、端口、编辑器与运行状态挂载，仅释放屏外媒体资源，不改变节点布局、选择、连线或持久化身份。

- `useMediaVisibility` 按最近的 `.canvas-stage` 共享 IntersectionObserver／ResizeObserver，视口外加 240px 预取缓冲；无画布祖先时使用窗口视口。图片离屏回到保持原宽高比的轻量占位，视频继续用原有静态 SVG 占位。
- `CanvasImage` 覆盖独立素材、折叠／展开素材组、会话图片、内容格、工作流预览与合成区域基底；按显示尺寸、150ms 稳定缩放与屏幕像素比选择 512／1024／2048 档。原图查看、编辑及合成输出读取路径保持；GIF/SVG、动画 WebP/APNG、不支持的格式和小图返回原路径。预览失败或损坏时回退原图，离屏等待中的请求不开始，迟到结果不覆盖另一素材。
- 原生命令 `canvas_image_preview` 复用 `readable_image_path` 权限，不扩展任意文件读取。静态 PNG/WebP/BMP 用已有 fast_image_resize 的 Lanczos3，缩放前后执行 alpha 预乘／解除预乘，保留 ICC 并烘焙 EXIF 方向。单解码队列与像素／内存上限防止大量原图并行解码；未修改既有 JPEG 缩略图、资产表或源文件。预览独立存放 app cache，键包含规范源路径、mtime、长度、档位和版本，完成后原子发布；写入后只清理该专用目录的受管缓存至最多 512 项／512 MiB，保留当前结果及未知文件。
- 视频已有串行、去重、失败冷却和修复机制继续保留。只有可见消费者才申请封面；失去全部消费者且尚未启动的队列项跳过，已启动请求完成后缓存；可见性变化不会重置一次自动重试预算。

合成 Chromium 验证采用真实 CanvasWorkspace、330 张卡片（30 近处＋300 远处）、9 条连线与 4096×2048 RGBA 图：

| 指标 | 改动前 | 改动后 |
|---|---:|---:|
| 图片场景已加载唯一图片的像素总量 | 251,658,240 | 3,932,160（-98.44%） |
| 视频场景封面提取请求 | 330 | 30 |
| 视频场景屏外封面提取 | 300 | 0 |
| 混合场景媒体 HTTP 请求 | 180 | 30 |
| 混合场景封面提取 | 165 | 15 |

原始数据见 [before.json](performance/canvas-media-2026-10-30/before.json)、[after.json](performance/canvas-media-2026-10-30/after.json)。像素量是资源规模代理，不能当作实际进程／GPU 内存；合成 IPC 不包含原生解码时间。开发构建／headless 的多轮帧耗时有波动，不宣称原生 FPS 全面提升。Rust 独立合成图计时：4096×2048→512 冷缓存约 78–81ms，暖缓存约 0.17–0.21ms；这是本机 debug 应用＋已优化依赖的单图结果，不等于真实项目首屏时间。

验收入口：`node scripts/canvas-media-performance-ui.test.mjs`、`node scripts/video-poster-visibility-ui.test.mjs`（均从 apps/desktop 运行），以及 `cargo test --locked --offline --lib commands::canvas_image_preview`。性能夹具 README 记录基线冻结办法；断言包含屏外不请求／移屏后加载、330 卡片与 9 条边几何不变、尺寸分档、屏幕像素比变化、透明像素与原图查看。Rust 覆盖透明彩色边缘、ICC／方向、缓存复用／失效／预算、小图、动画与超大解码跳过。

既有透明、画布媒体、内容媒体、视频封面恢复与媒体预览回归通过。媒体生命周期沿原断言在独立 Vite 缓存下通过；原默认缓存存在依赖预构建缺文件。旧 `canvas-conversation-cards-ui` 仍将完成卡片阴影断言为 none，与已确认 HUD 阴影冲突；修改前冻结源码和修改后均同样失败，本次未修改该视觉断言。TypeScript 与独立 Vite 构建通过。仅使用合成资料／临时库；前后端需配套重建，未操作用户素材库、打包发布或修改现役客户端，原生 Windows 大库体验待验。

**2026-10-24 发布状态：** 本轮相关桌面源码已随 Windows **26.10.2401** 发布，分类 Cloud **0075／jev-proxy v10** 已先行上线，图谱保持隐藏；此前专项中的「未发布」为开发时记录。完整验证范围、现役与回滚见 [桌面自动更新](DESKTOP-UPDATES.md)。

> 状态（2026-09-17）：项目画板、多线程及后续交互已纳入 Windows 26.9.17 本地包；当前验收以 PCU0–PCU6 与 PROJECT.md 为准，真机完整剧本和升级副本对账未全部完成。
> 当前契约：项目是一块画板；视觉规范独立保存，项目仅引用所选版本；旧用户可见会话不迁移、不 backfill，素材、文件、项目、计费和底层执行审计继续保留。
> 本页保留数据边界与验收，已删除被替代的 CS 方案和 PB 历史回填执行单。历史实现见 Git。

## 2026-11-10：确认删除项目后不再由任务状态否决（源码待发布）

产品决策以 PROJECT.md「删除保护」为准。复用 `ProjectDeleteDialog`、`useProjectDeletion`、store 路由和 `delete_project_managed`，去掉运行任务禁用、单独放弃结果勾选及待处理 Run 集合变化校验。SQLite `0055_project_delete_without_task_veto.sql` 移除普通生成／Agent 和工作流的旧删除触发器；活动、等待和未知状态只作影响统计。删除不再要求先保存即将丢弃的画板。

本地待交付与未结束 Cloud Agent 记录在同一删除事务写入放弃原因，执行记录沿既有外键解除项目／线程归属，状态、接受事实和账单不改；生成 JSON 的项目身份同步清空，迟到的生成持久化仍保持脱离。原生删除自动排队等待已开始的 Agent 入库临界段释放，不再要求用户重试，也不等待远端任务终态。`discardProjectWorkflow` 停止本地调度、计时器和后续保存，不把它当作远端已取消的证据。旧 `discard_pending_results` 参数仅兼容读取，不再作为删除前置条件。

默认保留素材和独占素材物理删除确认保持。存在活动任务时共享文件原位保留，避免转存改变正在使用的路径；空闲时继续原共享转存和恢复日志。失败事务回滚、物理文件指纹变化和共享／外部引用保护保持原契约。

验证入口：`project-deletion-ui.test.mjs` 使用正式组件和模拟 IPC；原生项目删除、旧库升级、生成迟到回写、本机对话、并行工作流与共享文件转存测试使用临时 SQLite／合成文件。未操作真实任务或用户素材库，未更新安装包。

本轮验证：7 组原生测试 **220 passed / 0 failed**；正式删除组件 Chromium 回归与 TypeScript 通过，前端隔离构建通过。覆盖活动／等待／未知状态、待交付结果、失效旧列表、保存失败、旧库 0054→0055、其他项目归属保持、迟到保存、审计／素材保留和共享路径原位保留。日志在 `.tmp/project-delete-confirmed-native/` 与 `apps/desktop/.tmp/project-delete-confirmed-*.log`，已查看删除弹窗截图；原生安装版需配套更新后生效。

## 2026-10-23：显式放弃待入库结果的历史实现（任务拦截已由 2026-11-10 规则替代）

后续确认面板优化：项目菜单直接打开 `ProjectDeleteDialog`，默认保留全部素材；`physical.exclusive_asset_ids` 与原删除指纹使用同一次 `plan` 的去重 ID 集合，前端按 ID 加载名称／封面展示，名单不完整时不允许勾选永久删除。保留现有确认指纹与删除事务核验，不从前端项目成员列表推测独占性。未保存结果的放弃选项继续独立确认，任务日期／编号改为折叠详情；删除失败不关闭面板，重新检查后重置选项。

检索后续实现：基础 `project_delete_impact(includePhysical=false)` 与可取消的 `project_exclusive_scan` 分离；后者使用独立 request ID、Tauri Channel 上报阶段／数量／基于已处理样本的剩余时间。停止操作等待扫描退出才允许关闭，覆盖注册前停止与等待 SQLite 锁的竞态；取消按行／文件检查，当前 SQLite 或文件系统调用结束后才能响应。独占素材列表默认收起，只有展开才挂载图片。检索中提交的删除固定为保留全部素材，成功扫描后自动执行；停止／扫描失败取消队列。路径归属索引在首个可删除候选出现时构建一次，保留素材删除不再重跑独占计划，仍执行原任务核验、共享文件转存和恢复日志。交互契约以 PROJECT.md 为准，合成回归入口见 fixture README。

- 当前库只读诊断发现 4 个项目的 5 条历史 `succeeded + accept` Agent 记录缺少整组入库检查点，虽已有最终资产，仍阻止删除；部分历史记录又不具备任务中心恢复需要的线程身份。保留原严格判断，不能仅凭首个最终资产认定全部产物已入库。
- `project_delete_impact.pending_agent_results` 返回这类结果的日期与 Run 编号；删除弹窗新增默认关闭的放弃选项，取消/重新打开重置。`delete_project.discard_pending_results` 为可选的已确认 Run 编号列表，旧调用保持原行为；后端在删除事务内比对集合，新增或减少待处理结果均要求重新确认，不扩大放弃范围。普通生成、工作流、云/本机 Agent 的活动或未知状态始终阻止删除。
- `delete_project_managed` 在同一 SQLite 事务重算未完成状态，只有显式放弃时从阻塞计数中排除成功且已接受的待入库结果；记录 `_bowerbirdResultAbandonedV1` 的本地原因/时间/原项目，再沿原删除流程提交，失败回滚。不修改云端状态、接受事实、账单或完成标记；物理删除仍须原指纹确认及引用/路径保护。
- 原生两个入库入口持有共享读锁，放弃删除持有排他锁直至后台删除结束；正在入库则立即提示稍后重试，不强行打断或阻塞普通并行入库。入库入口在联网前与刷新后核验项目仍存在，防止迟到请求向已删项目写入；前端成功删除后同步解除本机执行镜像归属。本地放弃审计在远端刷新时保留，不能由远端注入覆盖。
- 验证采用临时 SQLite、合成文件和模拟 IPC：默认阻塞/明确放弃、审计与已有素材保留、跨项目隔离、旧确认回滚、活动/未知状态拒绝、物理删除独立确认；界面覆盖日期编号、取消重置、选中后仍有活动任务禁用、失败通知及 420px 布局。命令与截图见 `scripts/fixtures/project-deletion/README.md`，本机日志 `.tmp/project-pending-results/`。真实用户库未修改；尚未构建或发布安装包，新后端需开发应用重新加载后使用。
- 最终验证：Rust 项目专项 **69 passed**、Agent 专项 **23 passed**、TypeScript 和项目删除 Chromium 界面回归通过，`git diff --check` 通过。界面服务使用隔离 1437 端口，测试结束已关闭；新增弹窗截图为 `apps/desktop/.tmp/project-delete-pending-results.png`。未重启用户桌面进程。

### 同日复发路径审计

- `cloud_agent_list` 的 100 条上限只限制最近历史；额外加载全部非终态，以及使用 `PROJECT_PENDING_AGENT_RESULT_SQL` 判定的项目待入库记录，保持稳定排序并去重。`cloud_agent_latest` 仍严格读取一条。避免历史增长挤出恢复队列及删除阻塞来源。
- `recover_agent_projections` 不再因缺少 launch/thread 提前跳过检查点核验；投影自身保持原身份约束，检查点仍从数据库验证整组资产、项目成员、画板映射、回执与 fingerprint，不能凭最终资产或成功状态补写。
- `cloudAgentNeedsAttention` 与自动入库资格分离；项目旧记录即使缺少线程/可恢复产物也保持待处理可见，但不会因此启动不具备条件的下载。已有完整有效检查点的旧记录仍视为完成。
- 隔离回归先复现历史截断、旧身份跳过恢复及待处理被过滤，再验证修复；106 条历史覆盖旧活动/未知状态/待入库记录、无项目旧结果排除、近期任务去重和 latest 上限。恢复测试覆盖缺 launch 的完整证据补标记、缺项目成员不误补，以及原有数据库重启崩溃窗口。Agent Rust **24 passed**、前端 runtime/activity **29 passed**；日志 `.tmp/project-pending-results/recurrence-*.log`。没有操作真实任务或调用模型。
- 最终复核：项目 Rust **69 passed**、TypeScript 与本次 diff 格式检查通过。未重复运行未改动的删除弹窗界面回归；上述界面验证为前一轮证据。

## 2026-10-16：生成失败诊断补齐（源码未发布）

生成会话的可检索身份为 `GenJob.id` / `job_id`。前端获得 ID 不等于后端已接单；旧流程在预检、权限等阶段退出时没有 task_queue 或画板节点，导致 ID 无法定位错误。

0035 增加独立的 `generation_diagnostics` 表，以 `attempt_id` 保存每次请求，按 `job_id` 索引。前端先调用 `begin_generation_diagnostic` 保存原始请求，再调用生成 IPC；参数解码错误由前端补记，执行函数内部的提前返回由原生 `track_attempt` 统一收尾。未带诊断编号的调用仍在原生入口记录。阶段更新包含显式输入与续轮合并后的参考路径、扩展名、存在性；`generation_diagnostics(jobId)` 返回全部尝试及当前任务记录。诊断查询不恢复、不重发任务。

诊断记录不是可执行任务；未完成收尾仅表示记录中断，不能据此声称模型失败或成功。会话详情右键可复制完整报告，包含可选的当前内存快照；旧版本未持久化的失败不伪造历史。无需补写或改动原画板/素材关系。类型/浏览器与隔离数据库验证不代替付费模型验收；原生更新后执行迁移才生效。

---

## 0. 一页结论

### 2026-10-28：画布素材库常用素材（源码未发布）

`CanvasFrequentAssets` 挂载于画布素材库底部，与上方分页列表分开布局；面板可收起并本机保存折叠状态，高频引用、手动固定各自横向滚动，只显示缩略图和次数，空手动行仅文本高度。`useCanvasFrequentAssets` 提升到 Workspace 保存列表并参与画板素材 hydration。手动添加激活后，按钮高亮、素材悬停描边和持续状态条提示点选，Workspace 根节点捕获真实素材点击，不新开选择窗口；支持素材库、仅画板素材、组内素材、生成图片和本机文件（先索引再固定）。使用专用画板 DOM 身份，排除内嵌控制按钮／portal，阻断拖拽／预览／详情／对话引用副作用；连续保存串行并去重，队列结束重读当前范围。完成／Esc／收起常用面板／切项目退出，关闭素材库仍可点选画板。非添加模式保持原有操作。

读取／固定／移除／检索及阈值设置五个 API 接受可选 `projectId`：「本项目／全局」同时筛选两行，默认全局，项目集合为 `project_assets` 加未隐藏 `canvas_nodes.asset_id`，兼容旧移除成员但仍留在画板的素材。高频默认按已有全局 `reference_count > 10`、引用次数降序／创建时间降序／ID 升序，不受素材库分页 500 条限制；复用全局分类目录的 `VISIBLE`，包括外部引用。显式手动固定可包含 `library_hidden` 素材，不改变文件、归属、引用次数或普通素材库可见性。「引用 > 数值 次」可输入非负安全整数，回车／失焦保存、Esc 恢复原值；阈值在全局偏好中持久化，旧设置缺字段时默认 10。`canvas_frequent_assets_set_threshold` 只更新阈值，返回列表同时携带 `threshold`，不改固定／排除 ID；编辑后直接点检索会先保存阈值，保存失败不继续检索。范围共用固定／排除 ID，`canvas_frequent_assets_pin/remove/refresh` 原子更新本机设置，普通设置保存和资料目录迁移不能用旧快照覆盖。只有显式 refresh 清理当前范围内排除 ID，全局检索清全部；同一素材属于多个项目时共享恢复结果。两行独立，允许同一素材出现在两行，移除任何一行不改变另一行和原素材。

验收入口：`pnpm --filter @bowerbird/desktop test:canvas:frequent-assets`；Rust `cargo test --locked --offline --lib canvas_frequent_assets` 与 `cargo test --locked --offline --lib core::settings`。新增 SQLite／临时设置测试覆盖默认 10/11 严格边界、旧设置默认值、自定义阈值与非法值／失败保存、553 项全量、稳定排序、隐藏／外部引用、删除与重开／次数增长、手动去重／独立移除、并发及失败保存、两行项目筛选／共享列表／项目检索边界、仅画板素材固定。浏览器使用合成 IPC，覆盖底部双行、空行紧凑／折叠恢复、阈值输入／步进／回车／失焦／取消／失败恢复、激活连续点选／退出、项目筛选、横滚、重载和画板拖入。夹具说明见 `apps/desktop/scripts/fixtures/canvas-frequent-assets/README.md`。本轮不增加计数入口、不追认历史、不改 SQLite 版本；原生后端需重新加载，真实用户库和跨 WebView 验收另行进行。

验证结果：常用区 Rust **14 项**、原设置 **11 项**，本轮阈值更新的完整 TypeScript、隔离 Vite 构建、常用区 Chromium 通过；前一轮素材库可见性／抽屉缩放两组 Chromium 已通过；宽／窄抽屉、深浅色激活状态、空手动行、折叠状态及默认阈值已截图检查。连续添加专项覆盖延迟全局固定 A → 切本项目 → 排队固定 B 失败，确认成功项保留、当前范围重读、加载结束且检索按钮恢复。缩放旧测试修正为不重复点击已选中来源（会切入空集合），并以现存项目名输入替代已隐藏的全局搜索框来验证后台刷新保留焦点。沙箱首次造成 Windows `realpath EPERM`、本机页面访问拒绝和依赖类型解析异常，解除对应测试进程权限限制后上述检查通过。额外全局错误提示静态扫描仍报告既有 `LocalChatPanel.tsx:107`（该处已在赋值时调用 `userErrorMessage`，扫描器未跟踪赋值），本轮新组件未残留该告警；未改动此无关组件／扫描豁免。

### 2026-10-18：画布内合成区域

产品约定见 PROJECT.md「画布内合成画板」。此区域不是一级项目画板或新增 Agent Runner；复用 `note_type: section` 加 `artboard: { base_asset_id: string | null }`，旧分区不受影响。Rust note 白名单接受该字段并限制为 section，基底注册项目成员；前端精确素材 hydration 同时读取基底 ID。移除边框不删除中央素材，基底物理删除后合成拒绝，禁止以空白悄悄替换。

`canvasArtboard.ts` 负责原图实例、object-fit 的实际图像矩形、相对像素坐标、裁切、层序与引用编号；同图实例不合并，原图附件按资产 ID 去重。`artboardRaster.ts` 通过既有 `read_image_data_url` 读取原图并保留透明区域，生成拼放 PNG 与干净基底编号红框 PNG。两张图与几何在打开合成窗口时一起冻结，像素基准长边最多 2048；画板范围以图片实际显示矩形为准，卡片边框和标题不计入。`CanvasArtboardDialog` 保存临时引用并调用现有普通生图入口，保留项目/线程/原实例对应关系；路由变更、原图缺失、超出参考数量和临时图失败不提交，提交按钮防重入。原图尺寸不等于模型最终输出分辨率，比例沿现有 provider 档位规则。

验证入口：`node --experimental-strip-types --test scripts/canvas-artboard.test.mjs`、`node scripts/canvas-artboard-ui.test.mjs`、`node scripts/canvas-section-resize-ui.test.mjs`（均在 apps/desktop），以及 `cargo test --locked --offline --lib core::project_canvas::tests`。浏览器使用合成 IPC，Rust 使用内存库；没有真实模型消费或正式素材库写入。原生数据字段要求前后端一起更新，旧后端会拒绝新字段。

扩展回归边界：合成画板、文本/画板逻辑合跑 47/50 通过，`creative-canvas.test.mjs` 的三个函数抽取夹具缺 `isVideoPath/useStore` 绑定，未改相应产品代码；本轮混合拖动夹具已补入新增 `expandArtboardSelection` 和原有 `setPendingNewCards`。`canvas-workflow-clipboard.test.mjs` 通过复制/粘贴数量检查后在 `copied workflow executes` 断言失败，尚未归因，不能宣称工作流完整回归通过。新增画板交互、透明像素、参考图准备失败零提交、请求坐标/引用、深浅色与窄窗口专项通过，截图在本机 `.tmp/canvas-artboard/`。

Bowerbird 的用户侧一级创作对象收敛为“项目”：

> **一个项目 = 一块无限画板；一块画板可以包含多条创作线程。**

画板不再是项目下面需要单独创建、命名和管理的对象。打开项目就是打开它唯一的无限画板；项目素材、所选视觉规范的引用、空间布局、普通生成、Agent Run、版本分支与时间线都在这个工作空间中协作。

“创作会话”不再出现在主导航，也不拥有画板。它降为画板内的 **创作线程**：由一次独立意图开始，并包含该意图的继续修改、重试、跨 provider 交接、Agent 处理和结果分支。普通 provider session、Cloud generation job、Agent `run_id/conversation_id` 仍是更底层的执行与恢复身份，不能冒充项目或创作线程。

```text
中央素材库
├─ canonical assets
├─ 文件夹 / 分类 / 标签 / 收藏夹
├─ 独立视觉规范（任何创作可选用）
└─ 项目 A = 一块无限画板
   ├─ 项目素材池与本次创作选用的规范快照
   ├─ 自由参考、便签、素材组和视口
   ├─ 创作线程 1
   │  ├─ prompt / references
   │  ├─ 普通生成 job / provider session
   │  ├─ Agent Run / 计划 / 审批 / 事件
   │  └─ 结果、继续、重试与版本分支
   └─ 创作线程 2
      └─ 另一组互不相连的执行图
```

首版完成后：

- 侧栏只管理项目，不再另列一份“创作会话”。
- 新建项目后直接进入空白画板；工具栏“新建创作”也是创建项目并进入画板的快捷入口。
- 若入口触发时已有明确选中素材，可将其作为项目初始素材和画板参考；“新建空白项目”始终忽略选择。
- 完全未修改的 provisional 项目退出后不落库，不制造“未命名项目”。
- 在画板空白区域发起新 prompt 时创建新线程；从既有结果继续、重试或启动 Agent 时沿用原线程。
- 时间线默认只显示当前线程，并提供“项目全部活动”；坐标永远不定义执行顺序。
- 拖素材进入画板、分组或移除不改变中央库文件夹、分类、标签或物理文件。
- 2026-09-17 显式例外：项目素材区右键「从库中删除 · 在画布保留」可将已有画板图片设为仅画板展示；素材库列表和数量排除该图片，文件、节点身份和引用关系保留。画板右键可重新加入素材库；最后一个可见画板实例移除后恢复库内可见性，避免孤立文件。实现与验收以 PROJECT.md 同日约定为准。

---

## 1. 决策背景与当前闸门

### 1.1 为什么替代“一画板一会话”

旧模型“项目 → 多个创作会话 → 每个会话一块画板”解决了生成详情、Agent 历史和空间画板三套状态不一致的问题，但仍有四个结构性冲突：

1. 无限画板本来可以在不同区域容纳多条独立创作线程，按会话拆板会把相关探索切碎。
2. 视觉规范选择、项目素材池和生成现场被分到两层，用户需要反复选择上下文；改善入口不代表把规范归属到项目。
3. 真实库副本中有 191 个普通生成来源和 24 个 Agent Run；逐来源建画板会把侧栏变成聊天历史。
4. “新建项目”“新建创作”“新建空白画板”都在表达开始一个工作空间，入口职责重叠。

新模型的代价是单项目可能积累大量节点，因此线程聚焦、定位、项目活动筛选、性能门槛和必要时的视口裁剪必须进入首版，而不是留给未知未来。

### 1.2 兼容范围

沿用已有节点/边/组/视口、generation/Agent link、ProseMirror 输入及 provider/计费/审批/TTL 的独立身份。旧 creative session、历史回填与副本演练仅作兼容证据，不恢复侧栏旧会话、不创建全局画板、不执行正式库回填。

### 1.3 当前发布闸门

PCU0–PCU6 完成前：

- 不得对正式用户库执行任何旧会话 backfill；0021–0023 与 `creative_backfill` 只保留为兼容代码和测试证据。
- 不再以“旧历史是否迁入新画板”作为发布条件，也不得为兼容旧会话继续扩展用户侧路由。
- 不得删除项目、中央资产、原始文件、普通 generation、Cloud Agent、计费记录或底层执行审计。
- 可以在临时开发库验证新建项目后的新链路；不得把复制库验证误写为正式发布完成。
- 顶层路由、项目归属、线程归属、节点身份和终态恢复任一仍存在双重权威时，不得发布。

---

## 2. 对象职责与不可变规则

### 2.1 中央素材库

- 资产文件与 metadata 的唯一权威。
- 2026-10-15 外部引用例外：本机文件面板拖入画板只登记资产身份、外部路径和指纹，不复制原图；外部资产保持库内隐藏，直到用户显式「复制到素材库」。移除节点不自动入库，删除/改名不操作外部原图，生成前校验可用性与内容变化；具体交互与边界以 PROJECT.md 同日约定为准。
- 文件夹、分类、标签、颜色和收藏夹负责长期整理与检索。
- 同一 `asset_id` 可以被多个项目引用，也可以在同一画板出现多个实例。
- 删除项目不删除中央资产；物理删除资产仍走现有危险确认。

### 2.2 项目

- 用户侧唯一一级创作对象，拥有标题、项目素材、创建/更新时间和一块无限画板；创作可引用独立视觉规范。
- 项目与画板生命周期一致：创建项目即拥有画板，打开项目即进入画板，删除项目即删除画板布局。
- 一个项目恰好一块画板；首版不支持项目内第二块画板、页面或 tab。
- 新项目必须有 `project_id`；不再创建长期 `project_id=NULL` 的画板。
- 项目标题是唯一标题权威，画板根不得再维护一份可漂移的标题。

### 2.3 画板

- 项目的空间主视图，不是独立用户对象。
- 保存节点、边、素材组、视口、编辑草稿和当前选择提示。
- 位置只决定展示，不决定时间、因果、重试父级或 provider resume。
- 画板“文件夹”统一称“素材组”；素材组没有文件系统或素材库归档语义。

### 2.4 创作线程

- 2026-10-20 普通生图参考图来源与隐式续轮规则见 `PROJECT.md`「普通生图按参考图来源决定画布连线」。专项验证入口：`scripts/canvas-reference-origin.test.mjs` 与 `scripts/canvas-reference-origin-ui.test.mjs`（在 apps/desktop 执行），后端覆盖 `core::project_canvas::tests`、`core::creative_session_contract::tests` 和 `core::generation_worker::tests`。
- 一条线程是一组有明确因果关系的执行图，可以同时包含普通生成、不同 provider 和 Agent Run。
- 在空白区域发送无父结果的新 prompt 时创建线程。
- 普通组稿引用多张画板结果但没有唯一父结果时，也作为无父结果的新创作发送，保留全部参考图及精确输入节点；不得仅因多图引用要求选择父结果。显式继续/重试及已确定唯一父结果时仍沿原线程（2026-10-10 修复，Windows 26.10.1001 已发布）。
- 从既有结果继续、重试、编辑历史轮、跨 provider 或启动 Agent 时沿用该结果所属线程。
- 单纯拖入素材、写便签、移动节点或分组不创建线程。
- 线程不是侧栏一级对象；默认通过选中节点聚焦，必要时只在项目内部提供轻量索引。
- 已进入执行历史的线程只能归档/隐藏，不能通过画板删除抹掉审计关系。

### 2.5 执行身份

- 普通 `task_queue`、provider session、Cloud generation job 和 Agent Run 保持各自状态机。
- `project_id` 与 `thread_id` 只用于本地创作归属和安全 correlation，不是恢复令牌或计费身份。
- Agent 计划、审批、usage、artifact 和终态继续以云端控制面为权威。
- 普通生成精确 refs、resume、retry 和跨 provider 交接继续以现有 generation 数据为权威。
- 草稿普通参考图的画板实例已不存在、但原路径仍对应中央素材时，生成投影为本轮建立独立引用节点并幂等恢复，不猜选同图的其他实例；现存节点的项目/路径/可见性校验与显式父结果校验保持（2026-10-13，源码修复未发布）。

### 2.6 关系不变量

1. 所有画板节点、组、边和线程属于同一项目。
2. prompt、output、Agent group 等执行节点必须属于线程；自由素材和便签允许 `thread_id=NULL`。
3. execution edge 两端必须同项目；除自由参考输入外，两端非空 thread 必须一致。
4. 一个 generation conversation 或 Agent Run 只能链接到一个线程。
5. 素材组可以整理同项目中不同线程或自由节点，但不会合并线程或改变执行关系。
6. 时间线顺序来自不可变事件时间、ordinal 和稳定 ID，不读取坐标或 DOM 顺序。

---

## 3. 用户路径与交互

### 3.1 创建入口

两个入口底层都创建“项目 + 唯一画板”：

- **素材创建项目**：从素材库的选中素材操作进入，显式传入素材身份，复用既有项目与画板归属链路。
- **新建项目**：首页「项目」页的主入口，始终忽略素材库当前选择，进入空白 provisional 画板并聚焦 composer。

在首次拖入素材、写入非空草稿、改名、创建组或发送前，项目仅存在于前端；原样退出不落库。首个非空 prompt 可以自动生成项目标题，手动标题始终优先。不再提供独立“新建画板”或“新建会话”。

### 3.2 打开与导航

- 首页顶部栏中央「素材库／项目」平级切换；项目管理为完整页面，点击项目卡片恢复项目画板和视口。无新增 Tab 切页。
- 两个首页视图之间保留浏览状态与滚动；从项目页进入画布再返回仍恢复项目页。首页子视图不改变原生 active project scope。
- 主区显示项目唯一的无限画板。
- 运行中、失败和未读聚合到项目项，点击后定位具体线程。
- 资产详情“回看生成过程”打开所属项目并定位节点；同一资产属于多个项目时先列出关联项目。

### 3.3 左侧素材源

- 画板模式下应用主左栏自动收起；收起轨宽约 50px（较原 72px 缩减约 30%），用户仍可手动展开；画板内素材源默认约占主区 1/3，可拖动调整。
- 素材源默认显示项目素材，可切换中央库搜索与筛选。
- 中央素材首次拖入项目时，`project_assets` 与画板节点在同一事务写入。
- 生成结果先进入中央库，再加入项目，并在原线程创建输出节点。

主屏与画板的创作图片操作共用一份决策：单击打开图片／会话预览，双击图片仅添加一次引用；普通浏览保持原入口，修饰键多选与拖动不触发预览或引用。节点超过轻微抖动阈值后才进入位置拖动。画板平移仅由按住空格时的左键拖动或中键拖动触发，普通左键点击空白区域只清除选择；触控板滚动与 `Ctrl/Command + 滚轮` 缩放保持可用。

### 3.4 线程与时间线

- 无父 prompt 创建新线程；继续、重试、跨 provider、普通/Agent 互转沿用父结果线程。
- 选中执行节点后聚焦该线程，其他线程降低对比度；“显示全部”只改变视图。
- 时间线默认展示当前线程；未聚焦时展示“项目全部活动”并明确线程边界。
- 时间线点击定位画板节点；画板节点可跳到相同事件。
- 线性时间线不得把版本分支伪装成单链，parent/edge 仍须可见。

### 3.5 拖放与素材组

- 左侧工具栏「辅助」板块提供吸附开关，默认开启并记住本机选择；节点边缘贴靠或隔开一定距离时均可对齐吸附，静止节点保持原位。对齐识别间隔最多 600 屏幕像素，吸附容差为 24 屏幕像素；同尺寸横排/竖排显示上下/左右两条辅助虚线，保持自由方向间隔，尺寸不同仅显示实际对齐边；关闭后自由摆放且不显示吸附线。
- 拖到普通素材并持续 hover 1 秒后显示“松开创建素材组”tooltip；只有在同一目标素材范围内松手才创建透明素材组。提前松手、移出、切换目标或取消拖拽均不成组，重新进入目标需重新计时。
- 拖到已有素材组时无需等待，松手立即加入。
- hover 已有组时轻微放大并显示浅蓝色边缘发光；退出或 drop 后恢复。
- 分组不改变线程、项目素材成员、文件夹或分类。
- 左键点击素材组在画板原位置展开全部成员，浏览/创作模式一致，不再整组加入对话框或直接轮播；展开采用主界面项目的边框、标题栏和图片网格风格，可收起。展开后的单图沿用当前模式的单图操作，右键保留显式整组添加和解散；展开不改变保存的组尺寸或成员关系。

### 3.6 删除语义

| 操作 | 结果 |
|---|---|
| 从画板移除自由素材/便签 | 删除节点，不删除中央资产 |
| 从画板移除已执行节点 | 设置隐藏，时间线、边和审计保留 |
| 删除素材组 | 默认解组保留节点；显式移除整组仍不删资产 |
| 归档线程 | 从默认画板/时间线过滤中隐藏，可恢复 |
| 删除项目 | 删除项目画板、线程和本地 links；中央资产、账单和低层执行审计保留；运行中任务先阻止 |
| 删除中央资产 | 走危险确认；相关节点变 tombstone，不改写历史 prompt 或边 |

---

## 4. 目标数据模型

> 以下是逻辑契约。PB0 必须先确认正式用户库仍停在 v20，再决定最终 migration 编号；未发布的旧 v21–v23 表名不能反向约束产品模型。

### 4.1 项目画板

`project_canvases`：

- `project_id`：主键并引用 `projects(id) ON DELETE CASCADE`，同时就是画板身份。
- `draft_json`：只存版本化 composer 草稿，不存标题、计费或 provider 状态。
- `created_at/updated_at`。

不新增用户可见 canvas id。项目标题和生命周期继续由现有项目表负责；视觉规范独立持久化，生成记录只冻结所选规范的 ID/版本/hash。

### 4.2 创作线程

`creative_threads`：

- `id`、`project_id NOT NULL`。
- `title`：仅用于项目内定位，默认取首个 prompt；不是侧栏一级标题。
- `origin`：`direct | generation_backfill | agent_backfill | merged_legacy`。
- `archived_at`、`created_at`、`updated_at`。

线程状态由 job/Run 与用户可见输出派生，不缓存第二份 `active/completed/failed`。

### 4.3 节点、组、边与视口

`canvas_nodes`：

- `id`、`project_id NOT NULL`、可空 `thread_id`。
- `kind`、`asset_id`、`role`、版本化 `payload_json`。
- `x/y/width/height/z_index/position_locked/hidden_at` 与时间戳。
- prompt/output/intermediate/final/Agent group 必须有 thread；自由 asset/note 可以无线程。
- 同一素材可在同项目出现多次；资产删除后保留最小 tombstone，不保存第二份原图。

`canvas_groups/canvas_group_items`：

- 以 `project_id` 归属；一个节点首版最多一个组，组内 `ordinal` 唯一。
- group 与 node 必须同项目；素材组不存 thread，不改变执行归属。

`canvas_edges`：

- `id/project_id/thread_id/from_node_id/to_node_id/kind/ordinal/created_at`。
- 两端节点同项目；目标执行节点属于 edge thread。`input` 的来源若为 `asset/reference`，可复用同项目其他线程的参考节点，保留原归属与执行身份；其他来源和续作/重试/分支仍须同线程。SQLite 0024 与 Rust 校验保持一致（2026-09-06）。
- SQLite trigger 与 Rust repository 双层拒绝跨项目、非法端点和 DAG 环路。

`canvas_views`：

- 以 `project_id` 为主键。
- 保存 pan、zoom、素材栏宽度、active node、focused thread、view mode 和 timeline scope。
- 视口与聚焦只是 UI hint，不是执行事实；继续沿用现有 clamp 与 debounce。

### 4.4 执行 links

`thread_generation_links(thread_id, generation_conversation_id UNIQUE, created_at)`。

`thread_agent_links(thread_id, run_id UNIQUE, created_at)`。

- 一个线程可以链接多个 ordinary conversation 和多个 Agent Run。
- `GenJob` 与本地 Agent checkpoint 携带 `project_id + thread_id`；旧字段只做兼容读。
- link 缺失时只能从已有本地执行记录补链，禁止重发 provider 或创建第二个 Run。

### 4.5 升级边界

SQLite 0021–0023 已承担项目画板 schema；旧开发会话 schema 的兼容识别由数据库迁移实现负责，不再假定用户库停留于 v20。升级只保留必要的派生 UI 兼容，不能删中央资产、文件或执行审计；复制库升级与数量对账仍按 PCU5/PCU6 验收。

---

## 5. 写入、恢复与历史迁移

### 5.1 新项目与执行写入顺序

1. 前端建立 provisional project，不写数据库。
2. 首次有意义修改时，单事务创建 project、project canvas、初始 project assets、节点和视口。
3. 首次发送时先创建/确认线程，写 prompt/reference、edge、local job identity 和 link，再启动 provider。
4. provider 启动失败不删除项目或 prompt，节点显示可重试失败。
5. Agent create 成功后立即 checkpoint project/thread/launch/run，再补 link；崩溃恢复不得创建第二个 Run。
6. 结果和用户可见 artifact 先入中央库与项目，再幂等创建原线程节点。

### 5.2 历史执行保留

不迁移旧用户可见会话，不执行 backfill，不按历史来源新建“未归档创作”项目。已有执行记录仅用于恢复、审计和安全的 link 补齐，不能借恢复重发 provider。升级前使用 SQLite Online Backup；复制库验收不能冒充正式用户库已验证。

---

## 6. 组件与代码边界

```text
ProjectCanvasShell
├─ ProjectSourcePanel       # 项目素材 / 中央库，复用 MasonryGrid
├─ ProjectCanvas
│  ├─ AssetNode / PromptNode / AgentRunGroup
│  ├─ CanvasGroup
│  └─ CanvasEdges
├─ CreativeComposer
├─ ProjectTimeline
│  ├─ FocusedThreadTimeline
│  └─ AllProjectActivity
└─ CanvasInspector
```

状态权威：

- SQLite/repository：project canvas、thread、node、edge、group、view、links。
- Zustand：active project、拖拽/框选、临时视口、focused thread 和运行中 UI 镜像。
- `task_queue` / provider：普通生成执行状态。
- Cloud Agent 控制面：Run、审批、usage、artifact、TTL 和终态。
- 中央素材库：资产文件与 metadata。

应复用现有画板纯函数、`MasonryGrid` 拖放、`CreativeComposer`、生成/Agent 安全投影、稳定节点 key、恢复逻辑和 `CreativeTimeline` renderer。

应退出：侧栏 creative session 列表、`CreativeSessionShell` 第二层页面、全局创作 UI、以 `creative_session_id` 路由整个画板的 API、项目删除后 `ON DELETE SET NULL`、逐历史来源创建独立画板的 backfill。

不得强行合并：普通 task queue 与 Agent Run、provider session 与本地 thread、Agent 审批/计量事实与画板快照、项目素材成员与画板节点实例。

---

## 7. 任务状态

PB0–PB7 历史实施单已由 §12 的 PCU0–PCU6 取代，删除重复任务卡及正式回填发布步骤。已完成的项目/线程数据层、投影和路由由现有代码与回归覆盖；未完成的原生 UI、升级和 legacy 清理不得因已发本地包而勾选完成。

## 8. 总体验收剧本

### P1：带参考创建项目

从中央库选中 3 张素材后点击“新建创作”；进入唯一画板，发送后项目正式落库并自动标题，结果入库并加入同一线程；重启后项目、视口、参考、prompt、provider 和结果保持。

### P2：空白项目与素材组

有多选时点击“新建空白项目”仍为空；原样退出不留垃圾项目。再次创建后拖入同一素材两次，只有一个项目成员、两个节点；hover 普通素材 1 秒后在原目标松手建组，drop 到已有组立即加入并显示放大和浅蓝发光；重启后恢复。

### P3：同项目多线程

在两个空白区域分别发送无父 prompt，得到线程 A/B；两者同时生成互不污染。聚焦时只突出目标线程；当前线程时间线不混入另一线程，项目活动包含两者。

### P4：分支与跨 provider

从线程 A 结果继续、编辑历史轮并重试，都留在线程 A 并产生明确边；Provider B 接收显式图片交接，不 resume Provider A session；移动和分组不改变关系。

### P5：Agent

从普通结果启动允许的 Agent Run，沿用项目与线程；计划、审批、事件和用户可见 artifact 正确投影。在 approval/running/feedback 阶段重启均恢复同一 Run；接受后入库且不重复调用或扣费。

### P6：升级保留

在复制库升级，核对中央资产、项目、文件与底层执行审计不丢失，不进行旧会话 backfill，也不按旧节点数量验收。

### P7：删除与审计

移除结果节点不删中央资产和时间线；线程可归档恢复；有运行任务时项目删除被阻止，终态后删除只移除项目画板和 links；中央资产、账单和低层审计仍在；物理删资产后显示 tombstone。

---

## 9. 测试、风险与止损

| 层级 | 必测内容 |
|---|---|
| 纯函数 | 坐标/zoom、吸附、建组、线程聚焦、历史区域布局、分支位置、edge 校验 |
| SQLite | fresh v20/开发兼容、1:1 canvas、thread CRUD、FK/trigger、delete/tombstone、幂等 link |
| Rust command | provisional materialize、成员 + node 原子写、运行中删除阻止、backfill/recovery |
| 前端 store | active project、focused thread、多 job、未读、flush、错误 prompt 保留 |
| 普通生成 | 首轮、续轮、重试、精确重放、跨 provider、后台完成与恢复 |
| Agent | create/checkpoint/link、审批、artifact、accept、TTL、FeaturePolicy 与故障恢复 |
| 兼容/性能 | v20 历史、旧 payload、300/1000 节点、长时间线、Windows 升级 |

| 风险 | 预防/止损 |
|---|---|
| 项目、线程、provider session 混淆 | 三层独立 ID；跨 provider/Agent fixture 为硬门槛 |
| 多线程互相污染 | 执行节点与 edge 强制 thread；自由素材只经明确 input edge 使用 |
| 巨型画板卡顿 | dry-run、300/1000 节点基线、viewport culling、未归档历史超门槛分片 |
| 历史节点重叠 | 按来源 bounding box 稳定偏移，保留内部相对坐标 |
| 错误合并历史 | 只用稳定 parent/correlation，不用 prompt 相似度 |
| 项目删除误删资产/审计 | 中央资产与低层执行独立；事务测试和运行中阻止 |
| create/link 崩溃重复 Run | checkpoint 后补 link，禁止因 link 缺失重发 create |
| 画板/时间线双写 | 同一 repository 投影，时间线不存第二份事实 |

止损条件：

- fixture 无法表达项目内普通/Agent 多线程时，不进入 UI 改造。
- 历史合并无法幂等、对账或稳定布局时，不运行正式 backfill。
- 出现 provider/Agent 重复调用、扣费或错误 resume 时，保持 legacy 并停止发布。
- 未归档历史超过性能门槛且分片规则未通过 preview 时，不写正式库。
- 项目删除不能证明资产与低层审计保留时，不开放删除入口。

真实 provider 测试继续沿用现有授权和事后透明报告，必须记录调用次数、token/图片、credits、provider cost 与失败/unknown；UI 重放、补链和迁移不得产生调用。

---

## 10. 接续顺序

按 PCU0–PCU6 尚未完成的验收继续；当前交付、自动化基线及未覆盖项统一见 PROJECT.md。不得重新执行已废止的 PB5/PB7 正式回填流程。

## 11. 文档维护规则

1. 本文是“项目即画板”专项当前执行权威；旧 CS 方案见 Git 历史。
2. 项目定位、当前进展、关键约定和踩坑仍只写 `PROJECT.md`。
3. 每完成一个 PCU 验收项，更新本文任务状态、准确测试基线和剩余门槛。
4. 涉及 provider、Agent、计费或云端边界时，同时核对 [PROJECT.md](../PROJECT.md#关键约定)、[对话契约](CHAT-PROVIDERS.md)、[统一 Harness](UNIFIED-AGENT-HARNESS-PLAN.md) 与现行定价／部署文档。
5. 只有用户说“存档”时才按仓库规则执行 git commit；单纯更新计划不自动提交。

---

## 12. 2026-09-04 审计纠偏与收敛计划（当前执行顺序）

本节覆盖前文中与它冲突的发布顺序、历史迁移和完成状态。以 PCU0–PCU6 的验收结果判断完成度；旧 PB 卡已删除，不重新执行历史回填。

### 12.1 本轮边界

必须保留：

- 中央资产、物理文件及其分类、标签、收藏夹等 metadata。
- 项目记录、项目素材关系，以及独立保存的视觉规范和已冻结的生成引用。
- 普通生成、Cloud Agent、计费、额度和 provider 调用所需的底层审计记录。
- 新架构下能够证明项目、线程、节点和执行归属的稳定 ID。

本轮明确不再保留或迁移：

- 旧 `creative_session` 的用户侧列表、独立页面、标题和导航位置。
- 把旧 conversation/Run 逐条回填成新画板节点的 backfill v2。
- 为兼容旧会话而维持的第二套 active state、全局创作入口和 `project_id=NULL` 正式画板。

删除旧表或旧派生记录仍是最后阶段的 schema 清理，不在前置修复中执行；这避免把“无需迁移旧会话”错误扩大为删除资产、项目或审计事实。

### 12.2 目标信息架构与 UI

```text
应用
├─ 首页（顶部栏居中切换，两个平级主视图）
│  ├─ 素材库：素材浏览 / 集合 / 标签 / 筛选
│  └─ 项目：搜索 / 排序 / 网格或列表 / 新建项目
├─ 项目工作区（顶层，唯一 projectId）
│  ├─ 顶栏：返回、项目标题、画板/时间线切换、项目操作
│  ├─ 左栏：项目素材 / 中央素材切换、筛选、拖入画板
│  ├─ 中区：无限画板 或 项目时间线
│  ├─ 右侧检查器：节点详情、生成详情、Agent 详情
│  └─ 单一创作器：新线程 / 继续当前结果
└─ 任务中心（全局临时层，不是顶层页面）
   ├─ 只显示运行中、等待审批、失败待处理的任务
   └─ 点击任务 → 跳到所属 projectId/threadId/nodeId 并打开检查器
```

UI 规则：

1. 首页顶部栏提供「素材库／项目」平级入口，项目目录不使用模态面板；不再列普通 generation session 或 Agent session。
2. 顶层内容处于首页或 `project(projectId)`；首页的 `libraryHomeView` 只控制素材库／项目目录，不新建原生项目 scope，也不存在独立的 session page 或全局 generation page。
3. 画板与时间线共享同一项目上下文。切换视图不改变项目、线程选择或检查器定位。
4. 左侧素材源默认“项目素材”，可切到“中央素材”；拖入只新增画板引用，不改变中央库归档。
5. 线程聚焦时，画板中其他线程仍可见但弱化；时间线默认显示当前线程，并提供“项目全部活动”。
6. 普通生成和 Agent 共用一个右侧检查器外壳；结果、输入、活动、成本为共享信息，审批和计划为 Agent 专属信息。
7. 一个项目工作区只挂载一个创作器。空白发起创建线程；从节点继续时必须携带完整节点定位。
8. 检查器与创作器使用停靠/覆盖层，不改变画板真实中心，也不制造第二套页面返回栈。
9. 任务中心的终态成功任务自动退出全局列表；其结果永久归入项目时间线。失败或等待用户处理的任务保留到处理完毕。
10. 退出项目必须原子清空项目内临时 UI 状态并回到项目管理页；显式选择顶部「素材库」则在保存与 scope 切换成功后去素材库。首页页签在本机持久化，项目中关闭应用记为项目管理，画板素材筛选不覆盖该记忆；provisional 项目按既有“无修改不落库”规则处理。项目目录保留搜索、排序、视图、尺寸及滚动；素材库进入画布时按既有生命周期卸载，避免与画布素材源共用本机模式。

### 12.3 前端状态模型

目标不是继续给布尔变量打补丁，而是让非法组合无法表达：

以下为工作区路由收敛目标；2026-11-02 首页导航在当前状态模型中复用 `libraryHomeView`，没有宣称已完成此目标类型替换。首页两个子视图共用无项目的原生 scope。

```ts
type WorkspaceRoute =
  | { kind: "library" }
  | { kind: "project"; projectId: string };

type ProjectView = "canvas" | "timeline";

type ProjectInspector =
  | { kind: "asset"; projectId: string; nodeId: string }
  | {
      kind: "generation" | "agent";
      projectId: string;
      threadId: string;
      nodeId: string;
      executionId: string;
    }
  | null;

type ComposerContext = {
  projectId: string;
  threadId?: string;
  parentNodeId?: string;
};
```

收敛规则：

- `WorkspaceRoute` 是页面渲染的唯一权威。过渡期可由 `activeProjectId` 推导，但不得再同时维护 `canvasMode`。
- `ProjectView`、`ProjectInspector` 与 `ComposerContext` 只在 route 为当前项目时有效；项目变化时统一清理。
- `assetId` 仅表示内容身份，不能表示画板实例。选择、继续、重试和详情定位一律使用 `nodeId`，并校验 `projectId/threadId`。
- `activeJobId` 或 `runId` 只能定位执行，不得单独决定页面；所有任务跳转先解析完整 owner locator。
- 普通生成与 Agent 不再各自注册全局打开/关闭事件；由项目工作区持有唯一检查器和创作器状态。

### 12.4 后端边界与数据不变量

```text
UI command
  → Project workspace service（校验 owner locator）
    → 单事务写入 canonical 表
      → project / canvas / thread / node / edge / execution link
    → task worker 只更新 execution 状态与结果
  → 单读事务组装 ProjectCanvasSnapshot
```

必须建立以下不变量：

1. `thread.project_id` 必须等于其 canvas 所属项目；node、edge、execution link 不得跨项目悬挂。
2. job/run 一旦绑定项目和线程，普通 upsert 不得悄悄改绑；如需迁移，必须走显式命令和审计。
3. `task_queue.status` 是队列运行状态唯一权威；payload 保存请求和 provider 结果，不得用旧 payload status 覆盖 failed/cancelled/done。
4. 投影重放是幂等补全，不是用户状态重置；不得清空 `hidden_at`、视口、分组或手工布局。
5. layout mutation 只更新布局列，不覆盖包含执行状态的完整 `payload_json`；执行 mutation 同理。
6. Agent 引用节点必须有稳定 execution owner；有执行历史的节点只能隐藏/归档，不能物理删除并级联断边。
7. snapshot 的项目、节点、边、线程、link 与 timeline 必须来自同一 SQLite 读事务。
8. provider session 首次返回后必须写回任务或 execution link，保证重启后的继续操作仍能恢复。
9. 所有继续操作使用 `projectId + threadId + nodeId` 查找上下文；`assetId + LIMIT 1` 不再参与归属决策。
10. schema 约束、service 校验与测试 fixture 至少有两层共同保护这些不变量。

### 12.5 分阶段任务卡

#### PCU0 — 契约冻结与基线

- [x] PCU0-T1：完成前端、后端、测试和文档四路冲突审计。
- [x] PCU0-T2：冻结本节的信息架构、状态模型、数据边界和不保留旧会话决定。
- [x] PCU0-T3：记录改动前基线：canvas 纯函数测试 26/26，TypeScript 编译通过；本轮收敛后为项目画板/路由/任务/runtime 契约 86/86、其余桌面前端契约 23/23、Rust 262 passed + 2 ignored，production build 通过。
- [ ] PCU0-T4：为每个 P0 冲突建立能先失败、修复后通过的回归测试。（owner、恢复、layout、路由 epoch、一次性 launch、FIFO 写日志、runtime 入库与 inspector 定域已有回归；仍缺真实 DOM + Tauri IPC 的整链路故障注入。）

验收：团队只引用一套顶层路由和对象职责；旧 PB 勾选不再被当成发布证据。

#### PCU1 — 唯一工作区路由

- [x] PCU1-T1：删除 `App` 本地 `canvasMode`，由唯一 route/`activeProjectId` 推导素材库或项目工作区。
- [x] PCU1-T2：统一侧栏、项目标题、返回按钮、项目删除后的退出行为。
- [x] PCU1-T3：provisional 项目创建后可立即进入；悬空项目 ID 必须安全回库而非渲染伪画板。
- [x] PCU1-T4：增加 enter/exit/delete/provisional/reload 路由测试。

验收：任何入口和退出顺序都不能产生 `projectId=null` 的项目画板，也不能让侧栏与主区显示两个不同项目。

#### PCU2 — 项目内检查器、任务中心与单一创作器

- [x] PCU2-T1：将普通生成与 Agent 详情统一到项目内检查器外壳。
- [x] PCU2-T2：任务中心只保留 active/attention 项，并用完整 owner locator 导航。
- [x] PCU2-T3：移除 SidebarStatus 的会话式历史导航和跨项目悬浮详情。
- [x] PCU2-T4：只在项目工作区挂载一个 composer，合并重复全局事件监听。
- [x] PCU2-T5：重启恢复更新项目投影，不自动劫持当前页面；仅待审批任务可给出非侵入提示。
- [x] PCU2-T6：复用生成提示词改为 project-scoped、带 request identity 的显式 composer load；项目内复用关闭检查器后交还同项目创作器，素材库复用先创建 provisional 项目，只有编辑器实际载入后才确认成功。
- [x] PCU2-T7：生成/Agent 详情改为画板右侧非模态检查器，不再给画板兄弟节点设置 `inert` 或使用模态焦点陷阱；普通查看时画板与时间线让出检查器宽度，进入生成编辑坞时才切换为透明全画板 overlay。

验收：一个动作只打开一个详情面板、一个创作器；跨项目任务点击总是先进入正确项目，再定位线程和节点。

#### PCU3 — 身份、恢复与并发一致性

- [x] PCU3-T1：投影重放保留 `hidden_at` 与其他用户编辑状态。
- [x] PCU3-T2：以 task queue 列状态修复投影，覆盖 failed/cancelled/done 重启场景。
- [x] PCU3-T3：snapshot 改为单读事务；拆开 layout 与 execution 的 payload mutation。
- [x] PCU3-T4：Agent reference 建立 execution owner，删除改为 hide/archive。
- [x] PCU3-T5：continuation 改用完整 node locator，移除 `assetId + LIMIT 1`。
- [x] PCU3-T6：禁止 job/run 通过通用 upsert 改绑项目或线程。
- [x] PCU3-T7：首次 provider session ID 持久化并通过重启恢复测试。
- [x] PCU3-T8：画板按 snapshot 中的精确 asset id 集合补水，不受瀑布流 500 条上限、组图折叠或当前筛选影响；过期补水响应不得覆盖新 snapshot。
- [x] PCU3-T9：启动恢复列表与实时事件按稳定 ID 合并；Cloud Run 以 `updatedAt` 较新者胜，generation 占位按字段补齐且不回退实时 turns/status。
- [x] PCU3-T10：继续/重试选择唯一父节点；普通与 Agent 提交冻结 project/thread/node、provider、视觉设定和 continuation token，跨组件重挂仍只有一个 project-scoped submission claim。
- [x] PCU3-T11：Agent 接受结果只有在全部 artifact receipt、画板投影与整组 fingerprint checkpoint 持久化后才退出待处理；启动恢复可补齐 receipt 已提交而 checkpoint 未写的崩溃窗口。

验收：并发更新不丢字段；隐藏节点不复活；终态任务不复活；同一资产多次放置也总能继续正确分支。

#### PCU4 — 项目 UI 完整化

- [x] PCU4-T1：左栏加入“项目素材 / 中央素材”切换与明确拖放反馈。
- [x] PCU4-T2：实现线程聚焦的其他线程弱化、项目全活动切换和稳定选择恢复。
- [x] PCU4-T3：统一普通/Agent 节点打开行为、loading/error/empty 状态与键盘关闭规则。
- [ ] PCU4-T4：验证检查器和 composer 对画板中心、缩放、选择与快捷键无冲突。（挂载互斥、非模态右栏、Escape 优先级和路由 loading gate 已落地；真实画板中心/缩放仍待 Windows 视觉验收。）
- [ ] PCU4-T5：补齐键盘、可访问名称、焦点回退和窄窗口布局。（检查器使用 complementary 语义并保留关闭后的焦点回退，节点为原生按钮；窄窗口与完整键盘漫游待人工验收。）
- [x] PCU4-T6：画板素材栏以素材大小滑块替代冗余拖放提示；尺寸偏好全局持久化，调整素材目标宽度及自适应列密度，不影响画板节点尺寸或画板缩放。
- [x] PCU4-T7：画板素材左键行为与创作模式统一：模式激活/生成编辑坞中单击图片预览、双击引用，浏览模式点击打开原图预览；项目 composer 不再空项目自动聚焦且提供显式退出创作模式入口。浏览模式按住空白并拖动即按系统框选阈值进入选区，支持缩放坐标、反向框选、Shift 追加与选中反馈。
- [x] PCU4-T8：强化画板创作模式的全局状态提示：主屏与画板使用共用工业细线及顶部居中“创作模式”标签，底部自由创作/会话编辑对话框沿用当前工业激活状态；退出创作模式后整套视觉提示同步撤销。
- [x] PCU4-T9：框选集合升级为真实多选：拖动或键盘移动任一已选节点时按同一位移量保持相对布局，且多选拖动不触发悬停建组；画板素材右键复用全局素材菜单，并在画板上下文中提供“移除所选”；工具栏、节点移除按钮及 Delete/Backspace 同样支持批量移出画板，不物理删除中央素材。

验收：用户无需理解 session/job/run 就能完成新建线程、继续、重试、查看过程和回到结果。

#### PCU5 — Legacy 与 schema 收口

- [ ] PCU5-T1：关闭并删除旧用户侧 session 路由、active state、命令与不可达组件。
- [ ] PCU5-T2：删除 history backfill 的发布入口；保留底层执行/计费审计读取能力。
- [ ] PCU5-T3：在全新 profile 和升级副本上验证后，编写最小 schema migration 清理仅属派生 UI 的 legacy 数据。
- [ ] PCU5-T4：删除旧项目删除策略实现，只保留“删项目不删中央资产/审计”的一条路径。
- [ ] PCU5-T5：清理冲突文档、feature flag 和只保护旧契约的测试。

验收：代码中不再存在能重新打开旧会话页面的路径；升级不依赖历史 backfill，且资产、项目、文件、计费和执行审计对账不减少。

#### PCU6 — 发布验证

- [x] PCU6-T1：现有前端 unit、Rust unit/integration、TypeScript 与 production build 全绿；真实 DOM + Tauri IPC 故障注入仍归 PCU0-T4。
- [ ] PCU6-T2：Windows 真机逐项走完 12.6 验收剧本并保存证据。
- [ ] PCU6-T3：对复制库做升级 dry-run 与资产/项目/审计数量对账；不做旧会话节点对账。
- [x] PCU6-T4：300/1000 节点画板、1000 节点时间线预算，以及并发字段隔离/任务重启恢复自动回归通过。
- [ ] PCU6-T5：经用户确认后再执行正式发布与 legacy schema 清理。

### 12.5.1 2026-09-04 实现检查点

本轮已把架构从“多个组件各自维护会话与异步状态”收敛为以下边界：

1. 项目路由由串行 controller 管理 `activeProjectId + routeRevision + pending`；进入、退出、删除和缺失修复共用一条队列，后端 active scope 成功后才提交前端 route，异步生成/导入完成前后都复核 project 与 revision。
2. 项目写入采用“工作区同步 `inert`/失焦 → 编辑器同步 flush → 严格 FIFO write journal → 视口 flush”的离开屏障；首项失败会阻止后续项越过，也阻止项目切换。后台快照只在 journal 完全成功后才能替换本地投影。
3. 初始素材 launch 与任务 locator 都是绑定 `projectId` 的一次性命令，按 request identity 条件 ack；`threadId` 即使暂时没有 node 也会在 snapshot 恢复后覆盖旧视图焦点，node locator 则等待精确投影且拒绝跨线程命中。手动 route 会清理旧检查器，较新的任务 locator 不会被排队中的旧 route 覆盖，未归属旧任务只在安全退出到素材库后打开。持久项目 snapshot 读取失败进入不可编辑的重试页，绝不降级为空白 provisional 画板。
4. 普通生成和 Agent 共用严格按 `projectId + threadId` 定域的项目检查器；任务中心只保留 active/attention，始终打开当前行最新执行并只用最新 turn 的 node locator；composer 与检查器互斥挂载。Agent 提交与普通生成一致留在画板，只有用户显式查看或需处理状态才进入检查器。
5. Cloud Agent 轮询、local task、整组产物入库与终态 reconcile 由常驻 runtime coordinator 持有，关闭详情或切换项目不会中断；同一 Run 的前端命令共用串行 lane，后端记录使用 CAS + 单调 merge，终态、`final_asset_id` 与 `downloaded_at` 不可被慢响应回退。入库只有在本地资产、整组 `artifact_received`、画板投影与匹配当前 artifact fingerprint 的 durable checkpoint 都持久化后才成功；重启列表会修复 receipt 后、checkpoint 前的崩溃窗口，并保持失败可退避/手动重试。
6. 后端 snapshot 使用单读事务；layout DTO 不可覆盖 execution payload；generation/Agent owner 不可改绑；继续操作校验精确父节点；投影恢复服从队列表状态并保留隐藏状态和 provider conversation。
7. 项目删除确认包含放弃待交付结果，不由 generation、Agent、对话或工作流任务状态否决；同一 SQLite 事务解除执行归属并保留审计，中央资产按独立文件选项处理。当前契约见 2026-11-10 记录。
8. 画板素材不再借用当前瀑布流列表：snapshot 中全部 asset id 通过精确查询补水，同一资产多节点不折叠，超过 500 条也不丢；snapshot、素材补水和后台刷新各自带 epoch，旧响应不能覆盖新项目或新图。
9. App/store 中项目级 assets、caption、prompted assets、auto tags、palette 与生成历史读取都冻结 `projectId + routeRevision + latest request`；A 的迟到响应不能写入 B。启动恢复同样 merge 当前内存：新 Run 不会被旧列表删掉，`recover_started` 稀疏 generation 占位会补齐 session/references/ratio 等持久字段而不回退实时状态。
10. 提交边界冻结 prompt/refs/ratio/provider/视觉设定与精确父节点；同项目 submission claim 位于 React 组件之外，检查器导致 composer 卸载/重挂也无法重复创建 job/Run 或重复消费 continuation。会话编辑坞的 revise 以显式 job id 寻址，异步 Agent compile 不能写进后来打开的会话。
11. “复用生成提示词”不再向可能尚未挂载的编辑器广播一次性 window 事件：store 冻结 prompt、参考图、维度源图和目标项目，App 完成项目路由，目标 composer 按 request id 一次性载入并确认。中心素材的生成来源读取不按当前 `project_assets` 过滤，避免迁移/恢复节点被误判为“无可复用记录”。
12. 画板边使用“规范执行图 + 当前 UI 布局”的即时投影：素材拖拽和键盘移动的每帧都直接更新边端点，组内素材边锚定到素材组；生成/Agent 详情停靠到右侧非模态检查器，画板按钮不再因旧全屏 dialog 的 `inert` 处理失效。
13. 画板素材栏右上角使用素材大小滑块，范围 96–320px、步进 8px，默认目标宽度 160px；主页在瀑布流可视区域右下角使用独立悬浮滑块，默认 200px；滚动时位置固定，使用圆头横线、上下刻度与圆形滑块，tooltip 为「素材缩略图大小调整」。两处素材区域支持触控板双指张开/捏合、Ctrl/Cmd + 滚轮调整对应滑块，普通滚动及画板自身缩放保持独立。最终列数按目标宽度计算，各列等分剩余空间，窄于目标时单列适配；宽度 240ms、位置 280ms 缓出过渡，按动画中的实际宽度跨临界点换列，卡片保持同一父节点以保留图片/焦点，兼容减少动态效果。本机分别记忆两处偏好并兼容旧项目三档选择（2026-10-15 更新）。
14. 项目画板复用素材库的创作模式边界：编辑器 focus 才激活，显式退出后恢复浏览；浏览态素材点击打开 Lightbox，创作态单击图片预览、双击才投递 `BOARD_ASSET_PICK_EVENT`。浏览态在空白处按下并越过系统式拖动阈值后立即进入框选，不再等待定时器或切换十字光标；框选命中在画板坐标中计算，不受 pan/zoom 与拖动方向影响。创作态同时显示共用工业细线、顶部标签及对话框激活标记。

当前验证：项目画板/路由/任务/runtime 86/86，其余桌面前端 23/23，Rust 262 passed + 2 ignored，`cargo fmt --check`、`cargo check --lib`、TypeScript、production build 与 `git diff --check` 通过。全程未写正式素材库、未调用 provider、未部署、未执行 legacy schema 清理。下一阶段只按 PCU0-T4、PCU4-T4/T5、PCU5 与 PCU6-T2/T3/T5 继续，不回头恢复旧用户会话。

### 12.6 自动化与人工验收清单

1. 从素材库新建空白 provisional 项目，立即看到该项目画板；不编辑退出后不产生项目记录。
2. 从任意项目通过侧栏、顶栏返回、删除项目或重载后退出，主区都稳定回到素材库，不出现空 ID 画板。
3. 同一资产在一个或多个线程放置两次，从第二个节点继续时只沿第二个节点所属线程创建分支。
4. 普通生成与 Agent 各启动一次，任意时刻 DOM 中只有一个 composer 和一个项目检查器外壳。
5. 当前位于项目 A 时点击项目 B 的活动任务，应用先进入 B，再聚焦正确 thread/node；关闭详情仍留在 B。
6. 应用重启时，后台 running 任务继续恢复，但不强制离开用户当前素材库或项目；等待审批只显示提示。
7. 将任务置为 failed/cancelled 后重启，项目节点和时间线保持终态，不重新显示 running。
8. 隐藏普通生成或 Agent 节点后触发投影重放，节点仍隐藏，边和审计 link 仍存在。
9. 并发更新节点位置与 execution 进度，两类字段都保留；snapshot 内不存在边引用本次快照未包含节点的撕裂状态。
10. 左栏从项目素材切到中央素材并拖入节点，中央资产的文件夹、标签和物理文件均不变。
11. 聚焦线程 A 后，B/C 节点弱化但可见；切换“项目全部活动”后时间线恢复所有线程且空间坐标不变。
12. 删除项目仅删除项目 UI/workspace 派生数据；中央资产、物理文件、额度流水、provider 调用和 Agent 审计对账不减少。
13. 在项目检查器点“复用”应回到同一项目并聚焦已填充的创作框；在素材库生成图右键复用应进入新的 provisional 项目并填充同一 prompt/参考图，不能只显示成功 toast，也不能因项目素材 membership 缺失显示“无可复用记录”。
14. 拖动任一带执行边的素材或素材组时，边端点逐帧跟随当前卡片，未释放指针且未刷新 snapshot 时也不得停留在旧坐标；键盘移动后同样立即更新。
15. 点击生成指令卡只在画板右侧打开详情；画板、顶栏和时间线仍可点击且不发生内容重叠，关闭后焦点回到原节点。只有点击“继续对话/重新编辑”进入编辑坞时才允许使用全画板透明 overlay。
16. 调整画板素材栏右上角滑块时，缩略图按三档即时切换大小；切换项目或重启后仍保留选择，画板节点尺寸与缩放值保持不变。
17. 新开空项目时默认处于浏览模式：点击单素材打开原图，点击素材组在画板原位置展开全部成员；聚焦创作框后，素材组仍只展开，单张图片共用单击预览、双击引用规则，退出创作模式后单图立即恢复预览行为。空白处按下并向任意方向拖动可立即框选多个素材，浏览与创作模式语义一致（2026-09-19 起创作模式同样允许框选），Shift 拖动框选可追加，普通空白点击清空框选；全程保持系统默认箭头光标。框选与拖动卡片（含文本便签）期间不得出现原生文字蓝底选区：便签容器 user-select 关闭（单元格 textarea 编辑选字不受影响），框选起点的 preventDefault 双模式生效。进入创作模式后共用工业细线、顶部标签和编辑框激活标记应同步出现，退出后同步消失。
18. 框选多个节点后拖动其中任一节点，所有已选节点保持原相对位置同步移动并逐项持久化；多选移动不能触发建组。右键已选素材应保留选区并打开与素材库一致的菜单，菜单顶部可一次移出全部选中节点；Delete/Backspace、工具栏“移除”和任一已选节点的移除按钮结果一致，均只修改画板，不删除中央素材。
19. 新提交普通生成／Agent 卡片的落位与相机规则见下方「新生成卡片就近放置」，产品约定以 PROJECT.md 最新条目为准。视频 asset 卡及文本卡表格沿各自专项；历史 reference/notes/media UI 与 Rust note 契约测试不能替代最新规则验收。

### 新生成卡片就近放置（2026-10-16）

调研采用官方资料：

- [yFiles 增量布局](https://www.yworks.com/pages/incremental-diagram-layout)：新增节点应尽量保留已有图形的相对位置，避免一次增量导致全图变化。
- [yFiles 局部布局](https://docs.yworks.com/yfiles-html/dguide/partial_layout/)：可以固定已有图形，将新增部分安置在原位置或邻居附近。
- [tldraw 坐标系统](https://tldraw.dev/sdk-features/coordinates)：持久画布坐标与屏幕／视口坐标分别处理；视角改变不应改写内容位置。

针对本项目选择轻量局部插入，不引入全图自动布局库。原实现存在三条互相竞争的规则：后端全图最右端／引用节点旧坐标作为初值，前端碰撞时回退视口扫描，新卡又强制居中。折叠结果、拥挤位置和远处无关节点会放大跳动。

`canvasReferencePlacement.ts` 负责可见来源解析与基于障碍边缘的就近搜索；间距使用固定画布单位，距离排序含稳定的方向平局规则。`CanvasWorkspace` 在当前挂载期间首次收到新卡时，以 DOM 实际尺寸和可见会话／素材组边界计算最终位置；先按引用顺序确定主锚点，避免多张分散引用的包围框角落落在所有图片之外。无可见来源时使用可用视口中心。分区框排除于障碍，已有素材不搬动；手动操作取消该卡尚未执行的自动落位。新卡队列逐项处理，避免一次快照只处理最后一张。相机调整与坐标计算分开，卡片可见即保持视图；Agent Run 接替已落位的启动卡，续轮折叠不重新摆放原会话。

验证：`canvas-card-placement.test.mjs`、`canvas-reference-placement.test.mjs`、`canvas-logic.test.mjs`、`canvas-conversation-cards.test.mjs` 合计 37 项通过；`canvas-reference-ui.test.mjs` 覆盖远处初值、普通／分阶段 Agent、折叠结果、素材组、分区、同批双卡、手动位置、刷新与重载，`canvas-conversation-cards-ui.test.mjs` 验证图片与端口交互；TypeScript 通过。使用合成 IPC，未操作正式库或调用真实模型。

边界：本轮改动为前端首次显示新卡时的最终落位，不对旧项目重排，不改后端离线投影或工作流手动放置契约。后台运行期间画板未挂载时仍保存既有后端坐标；重新打开项目沿恢复坐标，不以新规则覆盖历史。源码未打包发布。

# Colab Phase 0 验证探针

用于核对 Bowerbird Desktop OAuth、Colab REST、Jupyter 传输和实例释放。CPU 通道实机回执见下文，Phase 0 完整门禁仍待验收。离线测试使用合成响应与 WebSocket 来回检查。

## 离线自检

Python 3.11 及以上。HTTP 依赖 Requests 2.32.5，在线 A 通道另需 websocket-client 1.9.2。仓库根下运行。

```powershell
python -m pip install 'requests==2.32.5'
python -B -m unittest discover -s spikes/colab-phase0 -p 'test_*.py' -v
python -B spikes/colab-phase0/probe.py --help
```

桌面现有 H3 图谱、运行身份和落盘流程在后续阶段复用。本探针独立验证官方接口，使桌面依赖、本机 ComfyUI 安装和生产配置无需参与。 [H3 复用入口](../../dev-doc/reuse/SERVICES.md#保留生成任务取消和启动恢复)

## 普通外部账号只读检查

本次 Phase 0 由项目负责人在 Google Cloud Console 选中 `bowerbird-colab-qa-261130` 后只读核对，控台配置保持原样。

- **Google Auth Platform → Data Access。** `Your non-sensitive scopes` 唯一一项为 `https://www.googleapis.com/auth/colaboratory`，描述为 “Read, write, and delete your Colab resources”。敏感和受限 scope 两栏为空。 [Data Access](https://console.cloud.google.com/auth/scopes?project=bowerbird-colab-qa-261130)
- **Google Auth Platform → Verification Center。** 控台显示当前 `Testing` 状态无需验证。生产发布时应按生产项目实际请求的 scope 和品牌配置核对 Google 的审核要求。 [Verification Center](https://console.cloud.google.com/auth/verification?project=bowerbird-colab-qa-261130) · [Google 生产验证指南](https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification)
- **Google Auth Platform → Audience。** 控台显示 `External`、`Testing`，用户计数为 `1 user (1 test, 0 other) / 100 user cap`。测试用户准入与配额项目 IAM 独立。普通外部账号仅加入测试名单、无项目 IAM 时的 REST 结果待实测。 [Audience](https://console.cloud.google.com/auth/audience?project=bowerbird-colab-qa-261130)

1. 在 Bowerbird 专用 GCP 测试项目启用 Colab API，建立 External Testing OAuth 应用和 Desktop 客户端，在 Data Access 页核对 `colaboratory` scope 分类。仅向测试白名单添加独立的个人 Colab 账号。当前 Google 规则允许最多 100 名测试用户，非基础登录 scope 的测试授权一般在七天后失效。保留控制台所示 scope 分类及应用审核状态。 [Desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) · [Google 测试用户规则](https://support.google.com/cloud/answer/15549945)
2. 在本机交互终端运行下列两组命令。操作员直接输入 Desktop Client ID 和不回显的 Client Secret，在打开的系统浏览器选择同一白名单账号。凭据留在当前进程内存，探针使用随机环回端口、PKCE S256 和 state。交互输入与浏览器标签请留在操作员本机。
3. 第一轮让普通账号仅加入白名单，分别保存带头和无头的脱敏状态。显式配额项目需要调用者拥有 `serviceusage.services.use`，白名单独立于测试项目 IAM。若普通账号失败，可在另一个获准对照组核对最小 IAM 权限，将结果归为不同账号条件。 [Google 配额项目](https://docs.cloud.google.com/docs/quotas/set-quota-project)

```powershell
$ColabQuotaProject = Read-Host 'Bowerbird Colab QA 项目 ID'
python -B spikes/colab-phase0/probe.py inspect --quota-project $ColabQuotaProject
python -B spikes/colab-phase0/probe.py inspect --omit-quota-project
```

`inspect` 默认核对 `subscription`、`specs`、`runtimes`，`--resource` 可选单项。`GetSubscription` 是 Free、Pro、Pro+ 的档位枚举。公开 REST 没有 PAYG 或余额字段。`ListRuntimeSpecs` 中的 `eligible` 代表账号规格资格，GPU 实际库存、分配成功和 CU 需单独测量。 [订阅](https://developers.google.com/colab/api/reference/rest/v1beta/TopLevel/getSubscription) · [规格](https://developers.google.com/colab/api/reference/rest/v1beta/runtimespecs/list)

## 单 CPU 实例验证 A 通道

使用上一步已验证通过的配额头设置，并在授权的账号与实验额度内执行一个短试验。若无头组通过，使用 `--omit-quota-project` 代替 `--quota-project` 及项目 ID。实例工作时限默认 90 秒，最多 120 秒，另留独立的清理回读时限。一次只创建一个 CPU 运行时，使用同一 UUID4 重试同一个创建请求，上传仅脚本内置的合成夹具和少量固定字节。

```powershell
python -m pip install 'websocket-client==1.9.2'
$ColabProbeId = [guid]::NewGuid().ToString()
python -B spikes/colab-phase0/probe.py cpu-a --quota-project $ColabQuotaProject --run-id $ColabProbeId
```

在释放确认前，请保留 `$ColabProbeId`。该标识对应本次唯一实例名 `bb-colab-phase0-` 加上去除连字符的 UUID。中断后探针先用原操作查回所有权，仅删除经创建成功响应证明归本次试验的实例。若输出 `CREATION_OR_OWNERSHIP_UNCONFIRMED` 或 `RELEASE_UNCONFIRMED`，立即按该 ID 在同一测试账号手工核对，可能有仍占用额度的实例。若确认为本次实例，再从已授权的 Colab 会话控制界面释放，复核资源消失和账单后才开始下一轮。进程强杀、断电或 Google 网络不可达时，控制台核对尤其重要。 [创建](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes/create) · [删除](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes/delete)

这条命令的成功证据包括 Jupyter `/api/status`、小文件双向校验、内核启动环回夹具、经 `/proxy/8188/` 的 `/object_info`、multipart `/upload/image`、单次 `/prompt`、`/view`、`/ws` 回显，以及立即重取 `GetRuntime` 后用原任务 ID 取回和重连。成功只说明无模型夹具通路。H3 生成与跨真实凭据到期仍需独立实测。`refresh_connection` 会分别记录令牌、到期时间是否变化。

HTTP 使用 Requests 的系统代理解析，含 Windows 注册表静态配置及环境变量。WSS 从相同解析器取代理，通过 HTTP CONNECT 连接，HTTPS 和 WSS 均维持 TLS 校验且拒绝重定向。若代理只发布 PAC／WPAD 自动配置，Python 不负责求值，请使用操作员网络已批准的静态 CONNECT 代理设置并同时保留 `NO_PROXY`。当前探针遇到不支持的 WSS 代理协议会明确退出。 [Requests 代理](https://requests.readthedocs.io/en/latest/user/advanced/#proxies) · [WebSocket 代理](https://websocket-client.readthedocs.io/en/latest/examples.html#connecting-through-a-proxy)

### 选 A 或 B 的证据

- 基准 `/api/status`、文件和内核失败时，先定位授权、Colab TFE 或系统代理。在这些控制项通过后，`/proxy/8188/` 若返回 404，先确认 `jupyter-server-proxy` 安装在实际提供服务的 Jupyter Python 环境并已加载。仅从 kernel 执行 pip install 不能证明 serving 环境加载成功。保留在正在运行服务中发现或未发现该扩展的事实，以及经过授权的加载步骤结果。HTTP 成功而 WS 失败时分别记录升级状态和出站系统代理测试。 [Jupyter Server Proxy 安装](https://jupyter-server-proxy.readthedocs.io/en/latest/install.html) · [端口代理](https://jupyter-server-proxy.readthedocs.io/en/latest/arbitrary-ports-hosts.html) · [Colab runtime 文件接口](https://developers.google.com/colab/api/reference/mcp/tools_list/get_runtime)
- 若 A 的原路径不能通过，先在同类公共 API 创建的独占 CPU runtime 上确认 Google 官方 `/colab/ssh` 能力。由获准操作员按官方 SSH 通道核验身份，并经本机 `127.0.0.1` 端口转发到 VM 内 `127.0.0.1:8188`，复验同一合成 HTTP／WS 夹具、真实续期重连和释放。CLI 实例成功只记录为对照，公共 API 实例实测才计入 B。保持 SSH 主机密钥验证，所选通道需有实际运行结果。 [Google Colab SSH](https://github.com/googlecolab/google-colab-cli/blob/main/docs/06_ssh_access.md)
- 选型后如需核对实际 ComfyUI，在独占 CPU 实例将版本固定为仓库许可版本，使用 `EmptyImage` → `SaveImage` 等无需权重的小图工作流。把实际 upload、单次 prompt、progress WS、history、view 的回读与无模型夹具回执分别记录。

### 真实到期和 H3 基准

真实跨到期试验需另开独占实例，提前核对获准预算、实际额度和可维持的工作负载。记录最初 `expireTime` 的相对倒计时，在原凭据到期前用 `GetRuntime` 续期。分别观测已经建立的 WebSocket、按原任务 ID 再取回，以及新 WebSocket 接入。通过查询原任务检验未重复提交，并记录供应商对活跃执行、空闲和释放的行为。短探针仅测试立即重取。官方 CLI 已移除客户端保活 ping，试验以实际任务活动为依据。 [Colab 连接信息](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes#ConnectionInfo) · [官方 CLI 保活变更](https://github.com/googlecolab/google-colab-cli/pull/144)

H3 使用的 MiniMax Video 和 Image 许可排除美国、欧盟、英国、韩国。消费版公开 REST 无可选地域字段。先确认真实执行区域为许可覆盖范围或取得覆盖本次部署的授权，再开始 GPU 实测。名称、出口 IP、代理地址和 API eligibility 都不足以证明地域或实际算力。 [视频许可](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/LICENSE) · [图片许可](https://huggingface.co/MiniMaxAI/MiniMax-H3-Image/blob/main/LICENSE) · [运行时结构](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes)

获准后按仓库固定版本、按模式权重与 SHA-256 逐项核对。先分别记录 A100 和 L4，G4 以账号规格和实际可分配为条件。记录首次启动、热启、下载和校验耗时、模型载入、单张图片、5 秒视频、峰值显存与内存，以及开始和结束 CU。未实际执行的单元格保留待测。 [版本与模式](../../dev-doc/COMFYUI-LOCAL-VIDEO.md#当前托管安装协议) · [权重和哈希](../../apps/desktop/src-tauri/src/commands/comfy_setup.rs)

| 实际 GPU | 地域授权 | 空闲磁盘 | 权重下载／校验 | 冷启／热启 | 单图／5 秒视频 | 峰值 VRAM／RAM | CU 开始／结束／消耗 | 释放回读 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A100 | 待测 | 待测 | 待测 | 待测 | 待测 | 待测 | 待测 | 待测 |
| L4 | 待测 | 待测 | 待测 | 待测 | 待测 | 待测 | 待测 | 待测 |
| G4 | 待资格确认 | 待测 | 待测 | 待测 | 待测 | 待测 | 待测 | 待测 |

证据只归档阶段、HTTP 状态、安全错误码、耗时及布尔结论。账号、令牌、Client Secret、完整回调和带凭据 URL 留在操作端。CU 以上游界面或账单实际读数为准，每轮在做下一次申请前对照预算、释放状态和账单。

## 通道 B 独立复验

通道 B 使用 Google 官方 SSH-over-WebSocket，在本机随机环回端口转发到独占 Colab CPU 实例的 `127.0.0.1:8188`。先经认证的 Jupyter 文件接口取得该实例的 OpenSSH 主机公钥，再核验 SSH 握手实际使用的主机密钥。客户端临时 Ed25519 密钥留在内存，测试上传、提交和下载只使用内置合成内容。OAuth、REST 和合成夹具复用 `probe.py`。本节脚本用于 Phase 0 短测。 [Google Colab SSH](https://github.com/googlecolab/google-colab-cli/blob/main/docs/06_ssh_access.md)

离线测试按照前文命令运行。新增用例覆盖审定源码摘要、合成夹具的作用域、WebSocket 关闭失败时仍回收套接字、SSH 线程退出和关闭失败的报告。三个入口都可以先用 `--help` 核对参数。运行在线复验需要经授权的独立实例和预算，并先完成前文 OAuth 只读检查。Windows 从仓库根目录打开交互终端，选择仓库外的本机目录放隔离环境和脱敏回执。

```powershell
$ColabProbeEnv = Join-Path $env:TEMP 'bowerbird-colab-phase0-venv'
$ColabEvidence = Join-Path $env:TEMP 'bowerbird-colab-phase0-evidence'
python -m venv $ColabProbeEnv
$ColabProbePython = Join-Path $ColabProbeEnv 'Scripts/python.exe'
& $ColabProbePython -m pip install -r spikes/colab-phase0/requirements-live.txt
New-Item -ItemType Directory -Force -Path $ColabEvidence | Out-Null
& $ColabProbePython -B -m unittest discover -s spikes/colab-phase0 -p 'test_*.py' -v
& $ColabProbePython -B spikes/colab-phase0/check_b_forward.py --help
```

在线入口始终需要审核通过的 `probe.py` SHA-256。由审查者核对当前检出的文件字节，跨平台使用不同换行时重新核对。项目 ID 和 Desktop client 只在操作终端提供。复验期间保存本轮 UUID，便于在释放状态未确认时查回原实例。

```powershell
$ColabQuotaProject = Read-Host '经过授权的 Bowerbird Colab QA 项目 ID'
$ApprovedProbeSha = Read-Host '审查通过的 probe.py SHA-256'
$ColabProbeId = [guid]::NewGuid().ToString()
& $ColabProbePython -B spikes/colab-phase0/check_b_forward.py --quota-project $ColabQuotaProject --probe-sha256 $ApprovedProbeSha --evidence-dir $ColabEvidence --run-id $ColabProbeId
```

需重查 A 与 SSH 升级时，可以用同一套参数和新 UUID 运行 `check_bridge.py`。仅复验 A 时可调用 `run_live.py`。各入口成功后仍需核对 `delete_readback` 为 404、`live_final` 的 `cpu_cleanup` 为 `released`。回执只保留阶段、状态码、耗时和布尔结论。

### 2026-11-30 实机短测（UTC+8）

| 检查 | 实机回执 |
| --- | --- |
| OAuth 与只读 REST | OAuth 回调和换票成功。授权测试账号在有、无配额项目请求头两组中均完成 Subscription、Runtime Specs、Runtime List，符合本轮 CPU 规格。 |
| 通道 A | VM 内部夹具返回 200。经 Google 鉴权的 Jupyter 基准接口可用，`/server-proxy/servers-info` 和 `/proxy/8188/object_info` 返回 404。本轮未观察到 A 路由。 |
| 通道 B | 创建 CPU 实例 3.23 秒。官方 SSH 升级 101，SSH 主机身份与客户端公钥认证、`direct-tcpip` 转发均通过。`/object_info`、multipart `/upload/image`、单次 `/prompt`、`/view` 均为 200，业务 `/ws` 升级 101 且回显一致。 |
| 收尾 | 前一次回执已观察到 B 数据转发和实例释放，本地 SSH 关闭失败。修复后复验确认转发与 SSH 关闭两阶段均返回 `ok=true`、DELETE 200、原实例 GET 404、`live_final.ok=true`。 |
| 额度基线 | 2026-11-30 约 22:34（UTC+8），Colab 官方网页资源面板显示 Pro、200.24 CU 可用、约 0 CU/小时、0 个有效会话。采样在短测 CPU 实例释放后，仅记录当时状态。 |

CPU 合成夹具支持选用通道 B 继续验证。真实 H3 图像和视频、GPU 算力消耗、跨到期后的完整任务交付、空闲行为，以及未获项目 IAM 的普通外部账号准入，按各自实机门禁记录。

首轮 CPU 到期实机在凭据切换时遇到网络和认证失败。之后经用户授权在 Colab 官方界面结束唯一会话，复核 0 个有效会话，按网页显示观察到 0.09 CU 余额差。 [CPU 到期实机回执](EXPIRY.md#2026-11-30-首轮-cpu-到期实机回执utc8)

第二轮 CPU 实机通过 OAuth 和代理的真实到期验证，原任务单次提交后在到期前后从 0 恢复至 14 个单元，最终产物未通过验收。API 释放读回确认，会话归零，本轮观察到 0.07 CU 余额差，两轮合计 0.16 CU。 [第二轮 CPU 到期实机回执](EXPIRY.md#2026-12-01-第二轮-cpu-到期实机回执utc8)

官方 Colab Notebook 网页未分配 A100，L4 请求回退到 T4，G4 在约 285 秒内未取得实机。已核对 T4 的硬件与会话释放，目标 GPU 的公共 API 分配待实测。 [Notebook 网页实机回执](GPU-INVENTORY.md#2026-11-30-官方-notebook-网页实机utc)

### 2026-12-01 本机 ComfyUI 无权重协议复验（UTC+8）

Windows 已安装的 ComfyUI Portable **0.45.0** 使用 CPU、独立数据目录和临时环回端口。一次 `EmptyImage → SaveImage` 的 `POST /prompt` 返回 200，WebSocket 升级 101。按同一 `prompt_id` 观察到两个节点执行、`progress_state` 完成和 `execution_success`，原 ID 的 `/history/{prompt_id}` 及 `/view` 都返回 200。`/view` 只传 `filename`、`subfolder` 和 `type=output`，与桌面 Rust 图片和视频客户端一致。 [图片取回](../../apps/desktop/src-tauri/src/codex/h3_image.rs#L323) · [视频取回](../../apps/desktop/src-tauri/src/commands/comfy_video.rs#L501) · [ComfyUI 服务端接口](https://docs.comfy.org/development/comfyui-server/comms_routes)

HTTP 下载与隔离目录内的 PNG 字节一致，解码得到 **64 × 32** RGB，逐通道核对像素为 `(0, 255, 255)`。本轮启动的进程已停止，端口已关闭。脱敏回执位于主工作区 `.tmp/colab-phase0-comfy-native/run-86c8525d89a74da08faefd07df200124/receipt.json`。此证据覆盖本机原生 ComfyUI 的任务、节点事件及图片取回，逐步采样进度、Colab 传输与到期续接、真实 H3 依各自工况验收。

### 2026-12-01 Colab 原生 ComfyUI 无权重协议实机（UTC+8）

同一轮 Desktop OAuth PKCE 授权完成 Colab 只读预检、实例创建及释放。通道 B 连接独占 Colab CPU 实例中的原生 ComfyUI **0.45.0**，执行无需模型权重的 `EmptyImage → SaveImage`。上传合成 PNG 后回读输入，字节完全一致。业务 WebSocket 升级 101，单次 `POST /prompt` 返回 200，在同一 `prompt_id` 下收到两个节点完成和 `execution_success`。`/history/{prompt_id}` 与 `/view` 均返回 200，返回的 **64 × 32** PNG 全像素核对通过。实例 DELETE 返回 200，原实例 GET 返回 404。Colab 官方资源面板起止均显示 **200.08 CU**，按当时面板精度观察到 200.08 → 200.08 CU，结束时有效会话为 0。现场脱敏回执位于主工作区 `.tmp/colab-phase0-qa/live-98625b6d949241a8b9f5267e98cd8558.ndjson`。

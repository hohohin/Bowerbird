# Bowerbird Cloud · 部署指引（凭据已备好）

## Windows 26.12.304 配套视频分析核验

生产 Worker 镜像 `6495ceffa9bf` 正常运行，重启计数 0，OOM 标记为 false。两个入口及理解调度、画面解析、口播转录共五个文件的 SHA-256 与冻结提交 `88355c00` 一致，生效并发为 4。使用同一镜像在独立断网只读容器运行五组回归，63 项通过。

生产 `jev-proxy` v25 为 ACTIVE。下载现役函数后比对视频标签协议和共享限额实现，均与冻结源码一致。生产限额配置摘要与每用户每分钟 60 次匹配，Edge 协议回归 10 项通过。本轮沿用现役部署。回执位于 `.tmp/release-windows-26.12.304/`。

## 2026-12-03 生产逐镜分析 Worker 核验

Windows 26.12.301 发版时，生产 Worker 已运行包含结构化镜头结果的镜像 `dba24eae73ec`。容器于北京时间 09:32 启动。容器内的 `library-visual.ts`、`runtime.ts` 与桌面冻结提交中的配套源码逐文件哈希相同，现役镜像的 14 项断网回归通过。本轮核验复用了正在运行的实例。

生产服务目录的 `active`、`pilot_only` 和单账号绑定均已核对。验收时，新镜像启动后尚无生产逐镜订单。下一笔试用订单可验证上游模型实际返回的镜头字段。现役部署记录与恢复脚本位于服务器 `/opt/bowerbird/deploy-backups/shot-facts-20261203-v2/`。回退前须核对队列与在途任务。

## 2026-12-01 角色声音提示词优化已部署

北京时间 04:52:37，生产 `generation-worker` 从 `76ec05f7caa3` 切换至 `dfe6581dd7af`。角色声音 Skill 以只读方式挂载。Chromium 中的声音卡使用新台词调用生产 DSH，首轮优化和同一会话续聊均成功，卡片保存的文本与续聊回复一致。[发布、验收与回退回执](../../project_logs/2026-12-01-voxcpm-voice-prompt-deployment.md)

## 2026-11-26 DSH · Cloud 付费基础设施关闭态已部署

生产已应用 0096，`chat-proxy` v20、`chat-worker` v14 和新版 VPS Worker 已读回。两个付费目录停用，现有账号继续按 0 Bcoin 试用。[发布回执和回退](CHAT.md#2026-11-26-0096-关闭态部署)

## 逐镜分析单账号试价

2026-11-25 北京时间 11:13:33，生产已启用单账号私价。定向迁移 `0104_library_shot_pilot.sql` 并发布 `understand-proxy` v58 后，才在同一事务登记试用账号并启价。两档分别为每镜 ≤15 秒 0.054 Bcoin、>15 至 60 秒 0.134 Bcoin。官网与 Edge 直连的匿名报价均返回 HTTP 401。真单及扣费由用户本人在 Windows 验收版确认。[生产部署回执](../../project_logs/2026-11-25-library-shot-deployment.md)

运营启用时原子设置该服务行 `active=true`、`pricing_ready=true`、`pilot_only=true` 和唯一 `pilot_user_id`，同时保留已核准的两档价格与定价版本。数据库对报价和建单共用已鉴权主体判断，试价行对匿名及普通登录账号的表查询均不可见。注册测试账号可以多次使用，每镜沿用既有余额、速率和成本保护。关闭新试单仅将该行设为 inactive 且 `pricing_ready=false`，保留私有标记、旧任务及其原价恢复。进入将来的公开报价需独立确认，清除私有配置后再开启公开门控。

## 素材库分镜复刻基础服务的关闭态部署

2026-11-25 北京时间 10:43:47，生产理解 Worker 完成首次切换。当时数据库为 `0103_library_video_shots`，`entitlement` v51、`understand-proxy` v57、`understand-worker` v35 的生产包均已逐文件读回，逐镜服务目录 `active=false`、`pricing_ready=false`。[生产部署回执](../../project_logs/2026-11-25-library-shot-deployment.md)

逐镜视觉理解使用 `library_video_shot_analysis`。2026-11-24 用户已确认上游账单。按已实测模型 `doubao-seed-2-1-lite-260915` 的 1.6 倍口径，单镜不超过 15 秒为 0.054 Bcoin，超过 15 秒至 60 秒为 0.134 Bcoin。每镜使用 1 fps 无声视频并一次返回三项结果。批量确认使用各待分析区间的合计，停止后仅已受理的镜头具有预留。整币消费者继续使用原有的整币分配及签名字段。本服务的余额和交易可通过 `entitlement.balances_milli` 和 `recent_transactions[].amount_milli` 核对，每千单位为一个 Bcoin。

1. 取得部署范围确认后定向应用 `0103_library_video_shots.sql`。保留当前数据库迁移历史，核对并行版本号。它增加镜头任务表、原积分批次千分余量、持有金额字段、只读精确余额视图和受限受理／租约 RPC。默认服务目录 `active=false`、`pricing_ready=false`。新任务、退款和未知状态按原积分批次记账并继承到期时间。
2. 定向部署 `entitlement`、`understand-proxy`、`understand-worker` 以及 VPS 理解消费者。保留已有 Worker/Edge 配置，新增 Worker 模型配置 `ARK_LIBRARY_SHOT_MODEL`。真实消费者要求 `BOWERBIRD_CLOUD_MOCK=false`。确认现有私有 `generation-temp` 桶允许至少 32,000,000 字节的 MP4；与整段描述共用已验证的签名对象路径。部署时保留 `LIBRARY_SHOT_ENABLED` 关闭。
3. 线上只读核对目录关闭状态、表/RPC 的 service-role 权限、未登录请求拒绝、登录账户合法镜头的报价返回不可用、现有钱包和异步任务照常读取。待单独决定准入范围和启价，再同时开启目录、`pricing_ready` 和 Edge 准入。该候选由全局准入控制，指定账号灰度需要独立账户门控。
4. 回退先关闭新单准入，保留查询、合法旧任务续传和旧 Worker 结算。未知结果按原任务核对供应商账本。确认无法交付后由服务端操作员通过 `control_library_shot('refund-unknown', …, p_safe_message => 审计原因)` 办理退款。保留新结构、回执和交易历史。24 小时后清理暂存文件、代理清单和输出正文，未知任务保留预留待核对。回退权益接口时旧客户端仍可读取整币字段。

部署前读取生产迁移履历、三个 Edge 当前修订及其来源、VPS 理解消费者当前镜像摘要与挂载源码哈希，分别比对现役文件与候选的共同基线。现役包含并行或更高修订时，在现役源码上定向合入本节差异并重新回归。未能对应现役源码时暂停替换。核对原积分批次字段、预留金额约束、钱包结算／退款函数签名；若已有其他 0103 或金额约束发生演进，先基于现役结构调整迁移并在其隔离副本验证。保存各组件当前部署版本以便定向回退。

分镜迁移独立于整段画面描述 0100、0101 以及分层生图 0102。部署工具应定向执行分镜迁移并核实实际履历，避免一并推送或登记未执行的并行迁移。Worker 先领取原理解任务，空闲且消费者声明对应能力时才尝试独立视觉队列。缺少可选队列 RPC 或表时保留原领取和清理响应。缺少精确余额视图的旧库继续返回原权益字段。三层入口仍需 0103 和全部新组件就绪后才准入。

隔离验证入口为 `apps/cloud/scripts/text-job-upload-db.test.mjs <PG-bin> <pg-driver> --library-shots`、Deno 的 `library-shot-edge_test.ts` 与 `understand-worker/library-migration-compat_test.ts`、理解 Worker 的 `library-visual.test.ts`。

## 2026-11-24 H3 空槽预优化与音色参考已部署

北京时间 11:45:44，现役 VPS Worker 切换到 `sha256:efbb87fbddc4d1f7fc1ec50e457827f35748026571dd8190ba939f089643f633`。本次发布范围为 Worker 的 `cloud-text-skills.ts`（SHA-256 `7ffc6b998898f1b6503921d48a7fc562ea9931c554816416047bcd6177b60c4b`）和只读挂载的 H3 视频 Skill（`50dbb22adfb8c7ea7edc5bec091c9ae5155de1cb3ed8ec53db5eb79d99882b42`）。切换前断网候选通过 10 项专项测试，切换后独立核对了现役文件、运行配置、挂载和容器状态。11:45 和 11:47 两次查询的五类活动队列均为空。

一次临时 QA 登录通过正式 Agent Run 接口完成了单图 Ref2VA 的真实优化，返回六个字段。结果把声音属性限定给 (S1)，保留新对白 `<d>[English] The train leaves at noon.</d>`。登录已清理。候选、哈希和优化后正文位于 `.tmp/h3-ref-voice-20261124/`。回退时先确认共用 Worker 队列空闲，再在 VPS 执行 `sudo bash /opt/bowerbird/deploy-backups/h3-ref-voice-20261124/release.sh restore`。

## 素材库画面分析关闭态候选

本候选包含 `0100_library_visual_catalog.sql`、`0101_library_visual_jobs.sql`、`understand-proxy`、`understand-worker` 和 VPS 理解 Worker。按顺序先应用迁移，再部署两个 Edge 入口，最后切换 Worker。生产配置保持 `LIBRARY_VISUAL_ENABLED` 未设置，`library_video_analysis` 目录条目保持 inactive 且 `pricing_ready=false`。只有另行获准启价时才设置经过账单核验的每小时 Bcoin 和报价版本，并配置 `ARK_LIBRARY_VISUAL_MODEL`。现有私有暂存桶必须允许 MP4、对象上限至少为 32,000,000 字节。校验匿名拒绝、已登录用户不可报价，以及原转录、复刻和图片理解兼容。

画面分析使用现有理解控制面和私有暂存签名传输。独立父任务整片预留一次，子段表独立租约和记账，从而兼容现有理解队列每条任务绑定唯一钱包预留的约束。上传提交核对对象路径、文件大小、MIME 和 SHA-256。Worker 在提交上游前再次校验对象摘要、静音 H.264 视频流、分辨率和时长。段回执保存可用的安全请求 ID、计量和媒体参数。最后一段成功后结算父任务。明确失败退还预留。提交后结果不明的段停止分派，原预留跨内容 TTL 保留供人工核对。查回供应商账单和回执，确认无法交付结果时使用受限 RPC `refund_unknown_library_visual(父任务 UUID, 审计原因)` 退款。该 RPC 不允许重投或扣费。过期清理移除画面代理、请求清单和描述正文，保留指纹和计量回执供对账。

需要回退时先关闭新任务准入，由现役 Worker 跑完已受理任务或对账后再回退服务。已冻结报价的父任务可以在关闭新准入后继续提交下一段。只读回滚保留迁移、历史预留与回执。此处记录候选步骤，尚未部署。

## 2026-11-23 文本编辑器 Cloud DSH 增量预览已部署

经用户确认，北京时间 21:32:50 切换现役 VPS Worker。文本编辑任务在上游模型生成期间通过现有私有 Run 事件发布正文预览，最终结果仍沿原持久化、计量和恢复链路提交。确认的新镜像仅叠加五个运行模块，现有 test-only 准入继续生效。部署前后五类队列均为空，五个文件在宿主与镜像中的校验均一致。[验证和回退记录](../../project_logs/2026-11-23-text-editor-cloud-stream.md)

## 2026-11-21 H3 视频 Skill 切换为官方结构版已部署

获用户批准后，17:38:52（北京时间）以同目录 UTF-8 临时文件原子替换只读挂载的 `/opt/bowerbird/agent-worker/src/skills/text/h3-video-prompt/SKILL.md`。原方法备份为 `/opt/bowerbird/deploy-backups/h3-official-structure-20261121/SKILL.md`，替换前后哈希分别为 `45e895c7a6e5c163cf9bf1ee3346878b4f1219aebaffe5644fad4db04c00f5a7` 和 `5fc3920853580ceea0d8abb3adee69923b4ee717f6fee7cf7ef2265321e23523`，新文件 13,769 字节。

宿主文件与 `agent-worker-generation-worker-1` 内 `/app/text-skills/` 挂载读回一致。容器内用现役 loader 加载 `text`、`reference`、`frames`（仅首帧与首尾帧）和 `r2v` 五种组合，均命中新哈希、`high` 思考并包含官方三字段／六字段结构。该文件在每次新任务开始时读取，无需重建镜像或重启 Worker；已开始的任务继续使用 checkpoint 冻结的方法。本轮无数据库迁移、无镜像切换、无付费模型请求。

回退：把备份文件按同一原子方式写回原路径，运行中任务不受影响。方法改动不等于改写质量验收，官方结构对新任务的实际遵循度仍需真实优化任务核对。

## 2026-11-21 指定账号可重复转录与字级时间已部署

经用户确认，16:21:37（北京时间）切换 VPS 理解 Worker，仅覆盖豆包录音文件识别适配器。现役镜像 `4fecd3f8645a51795939f8c23b644161265caaabddba9be750a0f5e7f1d3d671`，宿主与容器源码和候选一致，切换前后五组活动队列均为空，消费者正常。16:26:32 独立读回确认原试跑任务已在四个句段补齐 350 个原生字词时间，保留原结果有效期与唯一一笔 1 Bcoin 结算。

16:27:47 独立读回确认 0099 定向应用，只移除限制账号累计一次的索引和受理检查，保留原 94 条迁移记录、权限及私有试价。16:28:38 完成 `understand-proxy` v55 到 v56 的部署读回，14 个文件与封存候选一致。独立检查确认线上匿名路由鉴权仍返回 401。仍仅向指定账号报价，每条 1 Bcoin、最长 7,200 秒，保留余额、请求频率和成本预算。新任务实际提交由测试账号进行。

若需暂停新试跑，先关闭指定账号准入，既有任务可按原账号和任务键恢复。开始重复受理后不能还原 0098 的账号唯一索引。Worker 回退标签为 `rollback-file-speech-words-20261121`，先评估是否会丢失新任务词级输出。部署回执位于 `.tmp/video-transcript-words-release-candidate-20261121/`、`.tmp/file-speech-repeat-0099-20261121/` 和 `.tmp/video-transcript-repeat-pilot-edge-20261121/`。

## 2026-11-21 整段视频转录指定账号试跑

经用户确认，12:00:36 定向应用 0098，生产回滚预演通过，原有 93 条迁移记录指纹一致。12:02:16 将 `understand-proxy` v53 切换至 v54，仅替换 `index.ts`，14 个文件逐一读回并校验。JWT 校验开启，闭态官网和直连匿名能力请求均返回 HTTP 401。

12:03:36 回读了单账号准入配置及私有试价，配置只允许指定已登录账号新建一条、最长 7,200 秒的任务。试价 1 Bcoin，上游预算 ¥2，公开转录开关保持缺省。12:04:11 独立复核确认匿名与已登录账号的公共目录均隐藏试价，私有桶允许 MP3，转录任务、预授权及暂存音轨均为零。部署未提交真实任务，用户可从 Windows 已发布的素材视频预览试跑。若需停止试跑，先关闭单账号准入，再确认在途原单能够查询和完成，最后停用试价。回退 Edge 时使用冻结的 v53 包，0098 可保留。部署与独立核验记录位于 `.tmp/file-speech-pilot-edge-20261121/` 和 `.tmp/file-speech-pilot-readonly-20261121/`。

## 2026-11-21 H3 R2V 建卡和提示词优化已部署

获用户批准后，03:51:02（北京时间）切换 Worker 至 `sha256:acb7b81d98e1524a8fa328b6f4d3001467614bd2bb674e0d31bc3f5cb2ca1c66`。从现役镜像定向覆盖 8 个工具能力和 Skill 参数文件，更新只读挂载的 H3 视频 Skill。现役 9 个文件与候选逐项核对，Skill SHA-256 为 `45e895c7a6e5c163cf9bf1ee3346878b4f1219aebaffe5644fad4db04c00f5a7`。环境、资源限制和会话挂载核对一致，重启和 OOM 为 0。切换前后五组活动队列均为空。

03:51:47 核验 Chat Proxy v18 ACTIVE、JWT 鉴权开启，7 个文件读回与候选一致，匿名报价请求返回 401。冻结的 v17 候选隔离验证新旧能力协商、请求存储和非法选项拒绝。断网 Worker 验证旧工具定义完整保留，只有声明 `h3_r2v` 的新客户端获得 R2V 选项，挂载的实际 Skill 接收图片、视频和独立音频数量，继续使用高思考。此次无数据库迁移，桌面入口随新版发布。生产未发起收费模型请求。

候选、哈希、队列与发布回执见 `.tmp/h3-r2v-cloud-candidate/`。回退先用 `edge-live-before` 的 v17 文件包恢复 Chat Proxy，再执行 VPS `/opt/bowerbird/deploy-backups/h3-r2v-20261121/release.sh restore` 恢复 Worker 和 Skill。

## 2026-11-21 H3 提示词优化结算修复已部署

新版 Worker 已保存改写正文和续聊标记，现役 0091 只允许 `schemaVersion` 与 `text`，导致 5 条改写任务在完成结算时返回 HTTP 409。获用户确认后，03:17:52（北京时间）定向应用 `0097_h3_text_continuation_settlement`，仅更新 `settle_agent_run` 的文字结果校验。旧结果继续通过，DSH 结果可多带一个布尔值为 `true` 的 `dshContinuation`，其他字段仍被拒绝。

隔离 PostgreSQL 使用原结算函数和积分流水复现 0091 拒绝，确认 0097 允许同一结果结算一次，旧格式和既有账本、租约及并发回归通过。03:18:27 完成生产只读核验，登记迁移与候选 SHA-256 `057fbf5625bf50261d270ee949a03bf4d1a05f19accaa67f33c1183efecad069` 一致，现役正文、所有者、权限与候选预期一致，原 5 条失败任务及冻结记录的指纹一致。本轮未发起收费模型请求。

部署事务、旧函数和线上读回保存在 `.tmp/h3-settlement-0097-20261121/`。回退前确认现役函数身份，用 `settle-before.sql` 恢复此前函数定义。回退会重新触发新版 Worker 的结算冲突。原任务状态和账本保持原有记录。

## 2026-11-21 H3 优化高思考、录音规则和原会话续聊已部署

获用户确认后，02:13:03（北京时间）切换 VPS Worker 至 `sha256:591bb0d4be92a1ce8b21f33e4fe70067cf3481fb3918c14f549218e0fab74254`，H3 视频 Skill 哈希为 `789eae6ee1fe5d75726f4f0f222c7aeae39ea356ef85603bde60f68d0603f016`。13 份目标文件读回一致，既有 DSH 会话卷、运行配置和资源限制通过校验，Worker 正常轮询，重启和 OOM 均为 0。

另一轮生产更新完成后，基于最新现役 Edge 重新叠加 H3 改动。02:14:28 发布 `agent-worker` v70（原 v69），02:14:32 发布 `chat-proxy` v17（原 v16）。两函数均 ACTIVE，原 JWT 设置保留，16 个文件读回匹配。02:15:27 复核运行队列均为 0，DSH 对话现行价格仍为 0 Bcoin，官网匿名 Agent 和 Chat 入口均返回 401。本轮无数据库迁移及真实付费模型调用。

断网候选使用现役固定 DSH 和回环模拟上游验证三种录音参数、首轮高思考，以及两次追问沿用首轮原生会话。桌面浏览器和原生回归验证续聊工具条、对话详情、原身份发送和重开。桌面入口仍随版本发布。

本机的 Worker 候选证据、双 Edge 下载备份及现役读回、部署前后只读回执分别位于 `.tmp/h3-continuation-worker-20261121/`、`.tmp/h3-continuation-edge-refresh-20261121/`、`.tmp/h3-production-readback-20261121/`。Worker 回退镜像为 `bowerbird/generation-worker:rollback-h3-continuation-20261121`，回退入口在 VPS `/opt/bowerbird/deploy-backups/h3-continuation-20261121/release.sh restore`。两个 Edge 分别使用本次备份的 v69 和 v16 回退，并保持原 JWT 设置。

## 2026-11-20 整段视频转录关闭态已部署

0092、官网新签名路由、`understand-proxy` v50、`understand-worker` v30 和 VPS 理解 Worker 已核验。公网新能力返回关闭，受理被拒绝，既有能力及原键查询保持可用。部署前后整段转录任务、价格、暂存对象和预授权均为零。真实豆包联调单独确认。[部署、线上检查与回退](../../project_logs/2026-11-20-file-speech-deployment.md)

获单独批准后，19:05:02 确认 0093 只为私有 `generation-temp` 追加 `audio/mpeg`。其后官网上传、豆包签名取件和原 UUID 查询在三条合成音轨通过，含实测 7200 秒片尾。测试对象均已清理，生产入口和定价没有开放。[隔离联调回执](../../project_logs/2026-11-20-file-speech-live-verification.md)

获用户确认后，20:28:31 切换仅更新 `file-speech.ts` 的 Worker 镜像 `f8ac9a4bb014…`。20:29 核对了现役文件、重启与轮询状态和生产数据库。入口仍关闭，价格为零条，旧镜像 `3e326352117b…` 已保留回滚标签。[切换及只读复核](../../project_logs/2026-11-20-file-speech-live-verification.md#按静音分句生产切换)

## 2026-11-15 受控 DeepSeek 结算与 HTTP 状态已部署

10:30:12 完成修正版 0091、`agent-worker` 65、`agent-run` 60 及 VPS 镜像 `ba9d2224f878…` 的生产核验。两个 Edge 的 18 个文件与 Worker 的四个运行文件均已读回。缺失用量的旧账未作追补，已标记新调用按冻结额及原调用凭据恢复。[数据库、运行回执与回退](../../project_logs/2026-11-15-agent-model-settlement-deployment.md)

## 2026-11-15 DeepSeek 请求取消已部署

VPS Worker 于北京时间 01:41:44 切换为 `cf2c2eef3d55…`，修复模型正文读取停顿时的超时与取消传递。生产候选隔离测试 79/79，01:42:31 核验通过。[文件哈希、线上核验与回退](../../project_logs/2026-11-15-deepseek-cancellation.md)

## 2026-11-15 Worker 控制请求与 Edge 正文限额已部署

8 个 Edge 及 VPS Worker 已按现役制品增量上线。Worker 镜像 `3a2dd891316c…` 于北京时间 01:14:33 启动，7 个运行源码及 56 个 Edge 文件哈希核验通过。部署范围、函数版本、线上探针与回退步骤见[部署记录](../../project_logs/2026-11-15-worker-control-deployment.md)。

## 2026-11-13 Seedream 5.5 已部署

用户明确确认后，北京时间 18:00:05 切换单文件 Worker，18:00:49 应用 0090；18:03:58 真实透明 PNG 验收完成，18:06:40 现役及单次执行复核通过。当前镜像 `243d949a5829…`，原镜像 `394ad4f896f4…`。详见[部署证据、验收边界与回退](../../project_logs/2026-11-13-seedream55.md)。

- 新模型：`doubao-seedream-5-5-261028`，Worker 独立环境变量 `ARK_IMAGE_MODEL_55`；普通生成支持原生透明 PNG，不发送 Pro fast 参数。既有 Pro／Lite、Agent 与分层模型保持。
- 数据：定向应用 `0090_seedream55.sql` 三条新服务。2K 20、1K／1.5K 10 Bcoin，第二张起参考图每张加 1，沿用 20261023 锁价与恢复；现有余额、价格、账本和旧任务保持。不要顺序推送未部署的其他迁移。
- Worker：只给现役 `src/cloud-generation/runtime.ts` 叠加本次独立配置、三服务路由及 PNG 参数，再增加上述环境变量。开发树还包含未上线 GPT 改动，不能整文件覆盖现役。已只读下载现役生成最小候选，冻结入口 `.tmp/seedream55/prepare.mjs`，单文件候选 `.tmp/seedream55/candidate/apps/agent-worker/src/cloud-generation/runtime.ts`。
- 顺序：备份现役镜像、文件与私有 env；核对队列空闲和基线后先部署 Worker、检查模型配置，再定向插入三条服务；通过权益列表、报价、原任务恢复及一次真实透明 PNG 生成／交付／唯一结算核验。无需部署 Edge 或官网；不发布整棵开发树。
- 回退：先将三个 `image_seedream55*` 服务设为 inactive，等待已接受任务完成／核对未知结果，随后恢复原 Worker 镜像、源文件与 env；不删除新服务、任务或财务记录，不重发旧任务。
- 桌面：源码复用动态模型菜单，5.5 排在 Cloud 首位；仅在服务器提供该服务时成为 Cloud 兜底，用户保存的可用默认值保留。旧安装包刷新权益可手动选择；自动默认及坐标标注随新版客户端生效。本轮未打包、发布或重启客户端。
- 验证：开发 Worker 22 项、现役单文件候选 14 项、`bcoin-db.test.mjs` 的三档报价／0–10 参考图边界／预授权重放及旧服务逐字段保持、`seedream-models-ui.test.mjs` 的真实菜单／默认保持／Cloud 切换／深浅色／窄窗口均通过。类型检查存在原基线错误，编译器以 Git HEAD 覆盖本次改动对照：桌面 1027→1027、Worker 2→2，无新增诊断；不能记为全量类型检查通过。一笔真实 2K 透明 PNG、官网网关交付、原键恢复、同键重放及唯一 20 Bcoin 结算通过；测试 Auth 已删除。1K／1.5K 与参考图没有真实生成，上游账单待独立核对。

参数来源：[官方 5.5 教程](https://console.volcengine.com/ark/region%3Acn-beijing/docs/seedream-5-5)、[图片生成 API](https://console.volcengine.com/ark/region%3Acn-beijing/docs/image-generation-api)，2026-11-13 核对。Bcoin 为本产品沿用的报价，不声明其等同上游新模型成本。

## 2026-11-13 微信支付联调服务已部署

0080、五个支付 Edge、官网账号和通知网关、商户 Secrets、分钟补偿及每日对账 timer 已上线。独立账号通过现役 Cloud 取得 ¥1／20 Bcoin 的真实微信二维码，公开购买能力返回关闭。线上版本、原站点目录、回退边界和验收进度见[微信支付记录](WECHATPAY.md#验证记录)。

## 2026-11-11 审查第二批已部署

北京时间 15:06:37 生产库读回 0087 及两项读取策略。理解服务升级至 v45，视觉服务升级至 v22。20 个运行文件逐一匹配冻结包，两个入口保留 JWT 验证。15:09:10 官网切至 `20261111-read-deadline-and-recovery`，5 个静态文件通过公网读回。生产策略的 12 项截止时间判定通过。专用测试账号已注销，使用该账号实际取回原单仍待验。[本批上线回执与回退入口](../../project_logs/2026-11-11-release-readiness.md#官网和-cloud)

## 2026-11-11 工程审查云端修复已部署

按用户确认，生产新增 0086，五个 Edge 已部署并完成 38 个文件的哈希读回：generate-proxy v45、understand-proxy v44、understand-worker v25、visual-profile v21、visual-profile-worker v19。原有权限和价格配置已核对。官网切至 `20261111-engineering-audit`，8 个公开文件与候选一致，已登录的公网原单查询通过。HTML Renderer 0.1.2 已从现役 Worker 完成并发渲染，队列回到空闲。生产数据库、官网、Renderer 的核验与可单独执行的回退步骤分别见 [Cloud](../../project_logs/2026-11-11-audit-cloud-deployment.md)、[官网](../../project_logs/2026-11-11-audit-site-deployment.md)、[Renderer](../../project_logs/2026-11-11-audit-renderer-deployment.md)。

## 2026-11-10 强化复刻语音已部署

用户批准后，0085、understand-proxy v43、VPS 语音适配和 5 Bcoin／次临时价已上线。真实词级识别、原单幂等、唯一结算和失败测试退费通过；其他价格、函数、环境及官网保持。桌面源码待发包，真实全流程成片仍待验收。[部署证据与回滚](../../project_logs/2026-11-10-enhanced-replication.md)。

## 2026-11-09 Agent 卡片与对话统一配套已部署

经用户明确确认，chat-proxy／chat-worker v3、VPS 聊天 Worker、官网网关及 0084 已上线，19:57:30（北京时间）核验通过。现役 Worker `sha256:27bcef4aceef9e2dfcd4b8fa2a8b31d53b819fd62d9781005e22b637c981eb0a`，官网 `/opt/bowerbird/website-releases/20261109-agent-chat-unification`；既有 Skill、环境、挂载权限、资源限制、其他云函数、JWT、RLS 和 0 Bcoin 价保持。真实小对话与原请求重放通过，26,400,065 字节输入／2,280,000 字节合成回复完整往返，大文本未调用模型。原用户任务未重提，桌面源码未发布新安装包。

首次切换触发挂载数组校验后自动回退 Worker／官网；修正为按挂载目标排序、比较全部字段后，启用同一候选并复核通过。回退镜像标签 `bowerbird/generation-worker:rollback-agent-chat-20261109`、官网上一版本 `20261109-agent-capacity`，备份目录 `/opt/bowerbird/deploy-backups/agent-chat-unification-20261109` 及 `-retry`。部署文件读回、迁移全文、完整验收与回滚边界见[统一专项记录](../../project_logs/2026-11-09-agent-chat-unification.md)；下方日期条目为历史部署状态。

## 2026-11-09 Agent 文本容量与 413 修复已部署

2026-11-09 Agent 文本容量修复已部署：现役官网遗留 64 KiB `request.json` 限制导致 HTTP 413，现已连同 Edge、Worker／DSH、0081／0083 和 Nginx 配套更新。16:59:27（北京时间）经公网上传 26,400,257 字节合成输入成功，读回长度与 SHA-256 一致，测试对象已清理；原失败任务已取消且预授权退回，未重提或调用付费模型。桌面源码未另打安装包。[部署证据与回滚](../../project_logs/2026-11-09-agent-text-capacity.md)。

## 2026-11-08 Cloud DSH Skill 服务端迁移已部署

11:09:50（北京时间）在四类活动队列为空时切换 Worker 为 `sha256:5d5190c9c6768203ac96dbd57827180ed40386d6b63e730f4bd176d0fcb7624c`。H3 官方指南版和文本编辑方法由 VPS `/opt/bowerbird/agent-worker/src/skills/text/` 只读挂载加载；客户端源码改为标识与业务参数，旧 H3 请求忽略其客户端方法正文。纯文字统一 processor 在模型执行前冻结方法及哈希，恢复不漂移。部署基于现役镜像仅叠加 5 文件和两行 Compose 配置，未部署 Edge／SQL 或夹带其他本机改动。

候选 22 项断网测试、卡片／底部创作框回归及桌面 TypeScript 通过；11:12 再核验现役只读挂载、5 文件哈希、原语言／官方模式、旧版兼容、registry／聊天模块和健康事件，restart 0。未调用真实付费模型、未发布桌面安装包；旧安装版仍携带旧正文，但服务端已改用 VPS 方法。[完整证据、维护及回滚边界](../../project_logs/2026-11-08-cloud-dsh-skills.md)。

## 2026-11-08 H3 文字结果结算修复已部署

用户明确授权后，09:08:30（北京时间）仅应用 `0082_agent_text_settlement`，补齐 `settle_agent_run` 的纯文字结果判定，修复已有 `text.result` 却因缺少图片／HTML 产物而返回 409 的问题。租约、状态转换、预算、原子计费和权限保持；未执行全量迁移或部署 Worker／Edge／客户端。隔离 SQL 先复现再通过；线上完整函数读回、0082 记录、service_role 执行权限及两条旧失败任务／hold／usage 快照保持通过。未提交模型请求，真实付费优化仍待复测。

旧函数备份 `.tmp/h3-failure-20261108/settle-before.sql`，回滚只恢复函数，不重算历史任务／账本；本次服务端修复不依赖客户端更新。详见 [部署证据与边界](../../project_logs/2026-11-08-h3-text-settlement.md)。

## 2026-11-07 H3 纯文本 Worker 已部署

08:13（北京时间）用户授权后，在四类活动队列均为空时切换 Worker。现役镜像 **`sha256:4e732efa289246a064883e997db99bac88ccdab6c4dbbf5dff4bed2afe6ba6b3`**，基于下述聊天版仅叠加输入 schema、文字改写和统一 processor 三份文件，修复 `textRewrite` 被拒绝为 `unified_agent_input_invalid`。候选断网 16 项测试通过；现役三文件哈希、文字输入／输出和聊天模块导入通过，服务正常、重启 0、无错误日志。环境、Compose、资源与安全限制保持；没有 Edge、迁移、价格或官网变更。

旧镜像标签 `bowerbird/generation-worker:rollback-h3-text-20261107`，源码备份 `/opt/bowerbird/deploy-backups/h3-text-20261107/`；回退前确认无运行任务，不重排未知结果。未重提旧失败任务或进行真实付费测试；桌面布局和零建卡修复仍待客户端发布。详见 [部署记录与回滚](../../project_logs/2026-11-07-h3-optimization-repair.md)。

## 2026-11-07 Cloud 对话已部署（0 Bcoin）

01:34:05（北京时间）真实链路通过。定向应用 **0077_chat_completions**；0078 及所有既有计费函数、原服务价格逐项保持，0068／0079／0080 未顺带应用。`chat-proxy v2` 保持 JWT 与内部 requireUser；`chat-worker v2` 关闭平台 JWT，内部校验专用 CHAT_WORKER_TOKEN。CHAT_ENABLED=true，聊天对所有已登录用户开放；原独立 Agent allowlist、支付 Mock 和其他模型开关保持。测试报价锁定 **0 Bcoin**，非零目录价格仍拒绝创建。

本次聊天部署镜像 **`sha256:8799ba09e5de45ed620b980f844f1ed8ee99c83cb5ee3bfb359206a1760b7b8e`**（后由上方 H3 修复镜像替代），基于原 `834246b4560cc…` 镜像仅增加聊天消费循环、DeepSeek 可选输出上限和三份共享协议／提示词。两份服务器 Dockerfile 同步复制规则；原 Compose、资源限制、DSH profile、既有运行时与模型密钥保持。仅新增 CHAT_CONTROL_URL／CHAT_WORKER_TOKEN，真实 DeepSeek key 仍只在 VPS。新增 Secrets 使原 16 个 Edge 版本各加 2，但代码包 SHA、JWT 及入口逐项保持；并未重部署其他函数源码。

官网仍为 `20261106-windows-26.11.602`，已有路由直接生效；没有改官网文件、下载清单或安装包。18 项线上检查通过：真实登录用户经官网 quote=0、一次 DeepSeek 文本回复、原幂等键取回／重放／冲突拒绝、唯一任务／hold／confirm(0)、余额不变，非法用户与 Worker 凭据拒绝；输入 521／输出 5 tokens，临时 Auth 已清理，审计账本保留。18 项离线运行时测试、0078 后补 0077 演练、真实库事务回滚演练、Deno 与候选断网导入通过；7 份 Edge 文件读回一致，Worker 无聊天错误。工作区全量 Worker typecheck 被既有 `video-audio-probe.test.ts` 的 node:child_process 声明错误阻断；该未部署文件未进入候选。

回退先设置 **CHAT_ENABLED=false** 停止新建，保留 get、Worker 和原任务结算；不删除聊天表／hold／usage，不重排未知任务。确需回退 Worker，先等待原任务完成，再使用 `bowerbird/generation-worker:rollback-chat-20261107` 和 `/opt/bowerbird/deploy-backups/chat-20261107/` 的源码／0600 环境备份。不得撤销现用官网路由。原始证据 `.tmp/chat-deploy-20261107/`；详见 [聊天协议](CHAT.md) 与 [行动记录](../../project_logs/2026-11-07-cloud-chat.md)。

## 2026-11-06 H3 提示词优化 Agent 网关修复

异机错误 `创建 DSH 统一 Agent Run 失败（连接未建立）`／Windows 10054 发生在模型执行前。桌面 Agent 控制请求仍直连 Supabase；本次复用官网网关处理 `agent-run`，并为统一 Agent 的签名清单上传增加固定路由。保持 Bearer、原任务身份及签名，不自动重发；未改 Worker、Edge、数据库、权益或计费。不能凭连接错误推断实际扣费结果。

**已部署：** 官网现役 `/opt/bowerbird/website-releases/20261106-h3-agent-gateway`，回滚目录 `/opt/bowerbird/website-releases/20261106-windows-26.11.601`。从现役复制，只改 `cloud-proxy.mjs`，86 个既有文件保持，配置／首页／安装包／更新清单／Nginx 不变。新文件 SHA-256 `76115109d001ce81f0496cb75a203b5f35457100cb691131df3026460db86426`，原文件 `375895f636e317659bc4ddfd0ae6d945341423a86e1d1abe740ec1a158623e0e`。未部署本地源码中另一个专项的 `chat-proxy` 路由，线上仍为 404。

固定 POST `/api/cloud/functions/v1/agent-run` 要求用户 Bearer；PUT 仅接受 `/api/cloud/storage/v1/object/upload/sign/agent-temp/runs/<UUID>/inputs/request.json?token=...`，JSON MIME、至多 64 KiB、精确 Content-Length，保留签名查询及 `x-upsert: true`，不转发 Bearer／Cookie／apikey 给存储。没有任意目标代理、私钥、自动重试或请求正文日志。

**验收：** 本机 30 项 Cloud／账号代理测试通过，Rust 配置 5 项通过。正在运行的 `cargo run` 占用开发目录锁，因此配置测试使用现有依赖独立编译；没有停止用户应用，未完成整应用 Rust 重建。候选、现役、服务器公网各 7 项检查通过（healthz 204、匿名及无效 Bearer 401、原生成入口保持、未开放路由 404、无效存储签名 400）；服务 active。没有真实付费任务、素材上传或 GPU 调用。证据在本机 `.tmp/h3-gateway-20261106/` 与服务器 `/tmp/bowerbird-h3-gateway-20261106/`。

**客户端与回滚：** 桌面 `CloudConfig.endpoint("agent-run")` 和 `agent_request_upload_url` 已修改源码，统一 Agent 清单上传调用新地址校验；仅客户端更新后生效，本轮没有重发安装包。客户端发布前可原子恢复旧官网符号链接并重启 `bowerbird-website.service`；新客户端发布后应保留该路由，不回退数据库／账本。H3 纯文本全链路在本次范围内，其他 Agent 媒体传输仍有原直连路径。

> 目标：把 `apps/cloud/` 的 Supabase 迁移 + Edge Functions 推上云端，完成 Auth/积分/算力的真实联调。
> 前提：你已在 Supabase 控制台拿到 Project URL / publishable key / secret key，并已在 `apps/cloud/.env` 填好方舟 key 与 endpoint id。

## 2026-11-04 微信支付 Native（源码，未部署）

0080、五个支付 Edge、官网通知代理、桌面扫码入口和维护任务已完成隔离验证。商户私有配置待填写，真实支付／退款／echo／公网通知未验，本次没有修改生产配置、数据库或安装包。配置清单、验收证据、定向部署及保留未决订单的回退顺序见 [WECHATPAY.md](WECHATPAY.md)；定时器样例见 [维护说明](ops/WECHATPAY-MAINTENANCE.md)。不能直接把现役 Mock 开关改为 false 视为接入完成，也不要顺带部署其他未发布迁移。

## 2026-11-02 注册及 Pro 月度赠币已上线

北京时间 **09:18:31** 完成定向 **0078** 迁移与 pg_cron 1.6.4 安装，**09:19:33** 恢复新下单／发码／兑换；Cloud 新注册 200、新订阅／续期每订阅月 800、年付 12 期、实际到账后 30 天有效已生效。迁移提交为新注册边界，已有账号／订阅／订单快照及已兑换回执不补发；旧零赠币未用码在新规则下兑换安排 800，旧 1100 码保留即时承诺且不叠加。

部署前下载现役候选依赖并备份 6 个被替换函数、账本／商品及触发器，在真实库回滚事务演练通过后上线。`create-checkout` **v30** 只增加赠币快照字段，`code-admin` **v6** 只透传逐码赠币金额；两者 JWT 保持开启，发布后下载源码与候选逐文件一致。`redeem-code v4`、`payment-webhook v30`、其余 Edge／Worker／价格配置保持；**0068／0077 未应用，支付仍 Mock**。切换时临时触发器仅暂停新订单／发码／核销，现已全部撤除。

月度任务 `bowerbird-pro-monthly-bcoin` 由 postgres 每 5 分钟执行 `issue_due_subscription_credit_grants_batch(100)`，并保留权益刷新的到期补发。**09:25:00** 真实定时执行为隔离测试计划到账 800，记录 `succeeded`；未通过手动调用 batch 冒充定时验收。

**09:22:36** 后台两文件上线，现役阶段目录 `/opt/bowerbird/website-releases/20261102-bcoin-gifts-admin`，回滚 `/opt/bowerbird/website-releases/20261028-windows-26.10.2801`。只变新码 800 文案及逐码 CSV 金额；85 个其他文件、网关、配置及三平台更新清单保持，现役和公网哈希通过。配套 Windows 包发布证据以 [桌面自动更新](../../dev-doc/DESKTOP-UPDATES.md) 最新记录为准；旧桌面固定兑换文案不会随 Cloud 更新而改变。

**09:36:15** 配套 **Windows 26.11.201** 已完成 TOS／CDN 哈希、原签名及公网验收。官网现役更新为 `/opt/bowerbird/website-releases/20261102-bcoin-gifts-windows-26.11.201`，网站回滚至上述赠币 admin 目录；Windows 只含 2801 基线加本次赠币增量，Mac 保持。该阶段仅更新 Windows 下载／清单及相同后台内容，账号／Cloud 网关和其他配置保留，完整记录见桌面专项。

**验收**：23 项真实隔离账号检查通过，包含注册、带签名权益、月付／年付／续期、同单／同码／同账号 issuer 并发重放、真实 Cron、旧零码／1100、7 天试用、已预留／消费退款阻断及完整退款。6 个测试 Auth 全部删除，账本审计保留、未用测试券停用，未发送真实邮件或调用模型。该验收使用 Mock 订单与原子 RPC，不代表微信收款回调链路验收。独立只读复核确认原 225 个钱包、346 个 lot 的余额与有效期、18 笔订单、225 个订阅及 9 个旧回执逐字段保持；owner／ACL／注册触发器及其他函数版本保持。

证据在 `.tmp/bcoin-gifts-rollout-20261102/`：`database-deployed.json`、`edges-verified.json`、`smoke-latest.json`、`independent-review.json`、`admin-published.json`、`rollback/` 和原函数／财务快照。官网脚本与报告在 VPS `/tmp/bowerbird-bcoin-gifts-20261102/`。财务快照仅存私有本机证据，不入库。Cloud 回退按下方前向兼容约定，保留已发赠币、原回执及应发计划；后台不能长期退回固定 1100 的旧文案。

## 2026-11-02 注册及 Pro 月度赠币（源码，未部署）

> 以下为本轮发布前准备记录；实际结果以上方已上线记录为准。

本轮为可审核源码与本地验证，未应用生产迁移、启用定时任务、发放真实赠币或发布桌面。规则启用后新注册 200，新订阅／续期及兑换每订阅月 800，年付 12 期，实际到账后 30 天有效；旧账号／已有订阅不回填。具体兼容及退款约定见 [定价方案](../../dev-doc/Bowerbird定价方案v2-订阅积分制.md#2026-11-02-注册及每订阅月赠币源码未部署)。

后续发布批次按下列范围准备并核验：

1. 保存现役初始化、入账、退款、兑换、余额刷新及管理员读码函数，商品默认值、相关账本与 Edge／后台源码；核验 0060、0070、0072 已应用。只定向应用 **0078** 并记录迁移历史，**不运行全量 db push，不夹带 0068／0077**。迁移不扫描旧用户、不改变已有余额和兑换回执。
2. 配套 `create-checkout` 冻结 `monthly_bonus_credits`／`bonus_valid_days`，`code-admin` 透传每码金额，均保留 JWT 和 Mock 开关；`redeem-code` 原接口可透传新回执字段，无需改支付或 Worker。切换期间暂停新下单／兑换入口，避免旧 checkout 在新规则启用后创建缺少赠币承诺的快照。迁移提交是注册触发器的新旧边界；已有 pending 订单仍按其原快照执行。
3. 在数据库所有者权限下启用 Supabase Cron，再执行 [bcoin-gifts-cron.sql](scripts/bcoin-gifts-cron.sql)。任务 `bowerbird-pro-monthly-bcoin` 每 5 分钟调用 `issue_due_subscription_credit_grants_batch(100)`；同名重跑更新任务，不新增重复任务。核对 `cron.job` 和实际 `cron.job_run_details` 成功记录、到期计划积压，而不只检查任务存在。安装与命名行为依据 [Supabase Cron 安装](https://supabase.com/docs/guides/cron/install)、[调度文档](https://supabase.com/docs/guides/cron/quickstart)。本地 PGlite 不包含 pg_cron，真实调度须上线隔离账号验收。
4. 发布管理员 `admin/index.html`／`admin.js`，以及包含新 Plan／赠送积分／兑换安排展示的桌面版本。**旧公开桌面会忽略未来安排字段，把即时 0 误写成不含 Bcoin，把即时 800 误写成旧码承诺**；不能把仅部署 SQL 当作完整界面上线。新版本号在实际构建发布时记录，旧包用户需升级，刷新权益只更新余额、不更新固定文案。
5. 仅用隔离新账号及测试码验证注册 200／30 天、首月 800、提前续期不提前发、回执重放、旧零码与 1100 兼容、试用不赠 800；用隔离已到期计划验证定时与刷新均不重复发放。对比老账号无补发、匿名／普通用户无法调用发放 RPC。测试账号清理后保留财务记录。支付继续 Mock，真实渠道与真实收款不属于这次验收。

回退采用兼容前向修复：保留 0078 表列、已发 lot／流水、原回执与未履约的月份计划，不删除或重算资金。若需紧急暂停定时任务，按名称 `cron.unschedule('bowerbird-pro-monthly-bcoin')`，不要删除整个 pg_cron 扩展；注意请求兜底仍会发放，暂停全部赠币还需在维护窗口定向修复 issuer／注册触发器并暂缓新承诺。**不能简单恢复 0070 整份函数或只回滚 checkout**，否则会漏发已承诺月份或造成新订单无赠币。修复后恢复定时并按实际到账日给足 30 天。

隔离验证：新增赠币 PGlite 16 组先红后绿，原 Bcoin 历史回归仍通过；Deno 兑换／签名／管理员协议 13 项及三个入口类型检查、Rust 回执兼容测试、桌面三组及后台 Chromium 回归通过。真实多连接并发、生产 pg_cron 与公开包原生升级需在发布时验收，本轮不将其计为已完成。

## 2026-10-25 后台昵称已上线／微信收款只读核验

仅定向应用 **0076** 并登记迁移历史，`admin_list_users` 新增昵称返回及搜索，鉴权与目标 UUID 保持；0068 未应用。官网在 2401 现役基础上只替换 admin 两个静态文件，现役 `20261025-admin-nickname`，回滚 `20261024-windows-26.10.2401`；所有 Edge（含 `code-admin` v5）、Worker、价格、环境及桌面更新通道未变。本地回归、公网文件、真实同名临时账号 API／浏览器操作及会员积分不变验证通过，临时账号已全部清理。实现、证据和回退见 [后台昵称记录](PRO-REDEMPTION.md#2026-10-25-昵称展示与搜索已上线)。

微信收款只读核验（2026-10-25）：线上 `BOWERBIRD_PAYMENT_MOCK=true`，`create-checkout` v29／`payment-webhook` v30 下载源码与仓库一致，均只实现 Mock。`SUPERUN_WEBHOOK_SECRET` 已存在，但当前用于 Mock 静态签名校验，不能视作真实渠道接入。数据库 18 笔订单全部 `provider=mock`（pending 15／paid 1／refunded 2）；该 paid 状态不代表实际收款。本轮未创建订单、修改支付开关或测试真实扣款。

已有基础为服务端商品价格／快照、订单、订阅和积分原子入账、幂等及内部退款；真实下单、收银台／二维码、渠道通知验签与金额核对、查单／退款、真实小额端到端验收仍未实现或未完成。本次只读配置检查发现的是 Mock 开关与 Mock 回调密钥，没有真实渠道 adapter 的部署证据。**用户随后于 2026-10-25 确认微信支付商户资质已完成，并取消 superun、改走微信支付直连**；商户资质状态以用户确认优先，不再等待申请。Native API v3 接入研究、技术参数和任务卡已补入 [收费化计划 P7](../../dev-doc/ARCH-ADJUST-PLAN.md#p7--订阅与支付)，本次研究未部署支付代码或发起真实交易。`wechat-login` v16 是网站应用 OAuth 登录，与微信支付商户接入独立。现役代码直接将 Mock 设为 false 会返回 503，不会开启收款。只读证据 `.tmp/admin-nickname-20261025/inspection.json` 与 `deployed-before/`。

## 2026-10-24 分类英文规则与 Windows 2401 已发布

本轮先存档源码 fd948497 并推送，再于 20:11（北京时间）定向应用 **0075**、部署 **jev-proxy v10**。从 v9 下载实际依赖构建候选，仅替换 jev 的 index／prompt／protocol、新增 translation 和 Ark 输出上限参数；其余依赖原样。生产 schema 演练事务回滚核对后正式应用，advance_classification 仅将过期依据从 created_at 改为 updated_at，原 Bcoin 结算保留。

候选类型／24 项 Deno／PGlite 与桌面 Rust 回归通过，下载已部署源码逐文件一致，JWT 开启；新表强制 RLS、普通角色无内部准备 RPC 权限、service_role 可执行，匿名请求 401。原价格和其他 Edge 版本保持，Worker 834246b4560cc… 不重部署，0068 未应用。无付费模型调用，线上翻译质量仍待真实样本验收。随后 Windows 2401／SQLite 0045 已上线，官网同步中文错误提示。

本机证据与旧 v9 完整接口备份：`.tmp/release-windows-26.10.2401/cloud/`。保留 0075 表、账本和缓存，不执行 down migration；新版客户端仍在线时不能恢复不支持英文协议的代理，应做向前兼容修复。官网与桌面分发回滚另见 [桌面更新](../../dev-doc/DESKTOP-UPDATES.md)。

## 2026-10-24 VPS 磁盘清理（已完成）

19:53（北京时间）按用户确认清单完成。删除 `/opt/bowerbird/website-releases/` 内明确列出的 30 个旧发布目录、`/tmp/bowerbird-release-windows-*` 内 8 个经 SHA-256 比对的重复安装包；执行 `docker builder prune --filter until=168h --force`，工具报告回收 2.469 GB 构建缓存。磁盘由 98%／约 1.1 GiB 可用降至 **69%／约 14.6 GiB 可用**，实际增加可用空间约 **13.5 GiB**；以磁盘实测为准，不累加 Docker 共享层估算。

**保留与回滚边界**：官网现役 `20261023-windows-26.10.2301`，最近两份回滚 `20261023-cdn-distribution`、`20261023-comfy-tos`，以及含独有视频的 `20260824191404` 均保留。其余 30 个旧官网目录已删除，历史文档所列对应回滚路径仅为当时记录，不再可直接执行。现役旧包下载、全部 Docker 镜像／标签、Worker 回滚、部署备份与证据均保留；旧目录中的 55 份环境配置已存入 VPS 受限备份 `old-release-env.tar`，没有下载到本机。

**验证与证据**：539 个保留文件哈希／权限与符号链接核验通过；77 个镜像标签及其 ID/digest 一致；两个容器 running、restart=0，renderer healthy，官网 PID 与现役链接未变，无服务重启。公网首页／后台、healthz 204、三平台更新跳转及清单、8 个旧包 HEAD 均通过，清单与 Windows 2301 发布基线一致。首轮镜像检查误比较了相对时间 CreatedSince；改按仓库／标签／ID／digest 复核通过，没有重跑清理。清单、日志、结果及公网报告在本机 `.tmp/vps-disk-cleanup-20261024/`，VPS `/opt/bowerbird/deploy-backups/disk-cleanup-20261024/` 保存保留文件校验、镜像清单、旧环境备份及结果。依赖漏洞和既有 understand/visual TTL 缺陷仍需独立处理。

## 2026-10-24 部署入口与旧路径清理（已上线）

19:04（北京时间）完成上线后核验。现役 Worker **`sha256:834246b4560cc60113c4f341c5c519c1c9cdf847585d0d156547dfaafbd4f77d`**，`understand-proxy v40`、`jev-proxy v9`，两条 Edge 均保持 JWT。基于实际现役源码定向清理：Worker 删除未接线 Agent DS 启动链、可选模板模式及其独占图片放行选项，移出未注册系列导演草案；Edge 仅修改各自的 `_shared/ark.ts`，移除无调用的同步生图实现，保留同步理解与 usage 账本。服务器两个 Dockerfile 已补齐六个共享文件，原基础镜像 digest 保留。

**部署范围**：保留线上三份已通过哈希校验的 Skill、449 个依赖包、env、Compose、安全资源约束和 test-only 闸门；未应用迁移，0068/0075 仍未应用，不带 GPT/分类英文规则等其他未发布源码。Edge 理解输出预算仍为已部署的 2000；本地 0075 的 6000 参数扩展未随本轮发布。官网、renderer、桌面及价格不变。仓库中的配置示例、旧脚本退役与历史文档修订不通过覆盖生产 env 生效。

**验证**：候选在 VPS 断网、只读、非 root 容器中 196/196 回归通过；两次 DSH 探针均通过 ACP 初始化、临时目录清理、统一/旧受控 processor、durable ledger、usage 与闭合工具面；四消费者导入与真实合成视频 ffprobe 通过。两条现役 Edge 候选 13 项 Deno 及入口类型检查通过，发布后逐文件下载核对，只有 ark.ts 变化。上线后四类消费者启动、running、restart=0，env 原样、源码哈希及安全约束通过；匿名请求均 401，队列与迁移保持，两个历史 outcome_unknown 不变。未调用真实模型、未产生本轮真实模型用量或用户扣费；本轮不替代新功能真实 E2E。

**扫描与剩余运维**：固定 Trivy 0.74.0 / `sha256:62b1e65e8869bc4b4c6aa4fa2b21595256c7c2f6018a9d9ad61caf87187c1969` 离线扫描候选，密钥检出 0，漏洞条目 CRITICAL 12 / HIGH 295。候选继承全部原镜像层，前后完整依赖 SBOM 一致；未扩大开放、未升级依赖，也未宣称漏洞已修复。新漏洞库解压约 1.6 GiB 一度耗尽磁盘，已仅删除本轮可再生成扫描缓存；报告与回滚仍保留。基线同库重扫未完成，不能声称有完整扫描差分。此次部署结束时磁盘 98%，可用约 1.1 GiB；随后空间治理已完成，见上方同日磁盘清理记录。依赖漏洞与既有 understand/visual TTL 缺陷仍需独立处理。

**本地检出限制**：此前 Windows 全量检查的 CRLF/统一 Skill 哈希、DSH 符号链接问题没有绕过或修改 manifest；现役下载的三个 Skill 原始内容均通过哈希，候选沿用该版本。禁止把当前本地全部源码直接覆盖 VPS。

**证据与回滚**：本地 `.tmp/vps-cleanup-deploy-20261024/` 保存 published.json、payload-manifest.json、base-comparison.json、两条 Edge 的 rollback/edge/verified 源码及扫描/SBOM/测试证据；VPS `/opt/bowerbird/deploy-backups/vps-cleanup-20261024/` 保存源码备份、0600 env 与验收报告。镜像回滚标签 `bowerbird/generation-worker:rollback-vps-cleanup-20261024` 指向此前 `92bd83125ab2…`；回退时恢复该镜像及本轮改动源码，两条 Edge 可分别重部署已保存的 v39/v8 源码并保持 JWT；无数据库 down migration。环境备份仅留 VPS，不下载入库。

## 2026-10-24 分类英文规则（源码，未部署）

本轮只涉及 `0075_classification_translation_usage.sql`、`jev-proxy` 及其 `_shared/ark.ts` 输出上限参数；不部署其他待办功能。先定向应用 0075，再部署保持 JWT 的 `jev-proxy`，最后加载 SQLite 0045 的新桌面。无新 Secret；继续使用服务器 Jev 和方舟配置。旧客户端无 `prompt_language`，保留原响应；新客户端校验英文协议标记，不能先发桌面再留旧代理。

缺译规则每个请求只准备一批，沿同一图片、原 body／幂等键续传；全部就绪后唯一领取 Jev。新增独立翻译 usage 与短期英文缓存，不存图片。准备期积分预留采用 `pending_settlement`，避免大词表误触通用 30 分钟预留过期；分类自己的 10 分钟无进展清理继续退款，活跃步骤更新活动时间，busy 查询不延活。0075 用精确锚点保留当前 `advance_classification` 财务实现，只调整其补标签过期依据；上线前须在生产函数备份上验证锚点，禁止覆盖现役 Bcoin 结算。每批增加内部供应商预算，用户仍按成功图片结算一次。

离线 Rust 分类 92 项、迁移 10 项、Deno 17 项及现役 Bcoin 模型上的 PGlite 通过，包括 254 条／64 批、并发／丢失缓存确认、长时间预留、重放和失败退款。未调用真实模型。回退保留 0075 账本和数据；新桌面仍在线时不可回退到不支持英文协议的代理。实现与用例见 [分类专项](../../dev-doc/LOCAL-CLASSIFICATION.md#2026-10-24-jev-内部英文规则源码未部署)。

## 2026-10-24 视频复刻普通文本已上线

视频分析改用 `response_format.type=text` 与文字提示词，保留 thinking 和独立语音转写。现役 Worker `sha256:92bd83125ab25006fc1638ba77da2754cd14df93b724e45b60e2079b69c16bc6`；24 项候选回归及真实文字分析／转写／单次 3 积分结算通过，测试账号已清理。环境、Edge、模型、账本不变。回滚标签 `rollback-replication-text-20261024` 指向前次 thinking 镜像。详见 [视频复刻](../../dev-doc/VIDEO-REPLICATION.md#2026-10-24-分析改为普通文本cloud-已部署桌面源码待发布)。

## 2026-10-24 视频复刻 thinking 已上线

在下方 Bcoin 现役 Worker 上定向将视频分析请求改为 `thinking.type=enabled`，运行镜像更新至 `sha256:30198cd72cf7cb414591c5bd91a59f11f12888770c1ef365b94d143c52538cab`；环境、Edge、模型、价格及账本保持。23 项断网回归与真实带语音视频分析通过，返回独立转写、一次 3 积分结算，测试账号已清理。回滚标签 `rollback-replication-thinking-20261024` 指向此前 Bcoin 镜像 `29f3e4b518be…`。完整记录见 [视频复刻](../../dev-doc/VIDEO-REPLICATION.md#2026-10-24-豆包分析开启-thinkingcloud-已部署)。

## 2026-10-23 Bcoin 计费已上线

2026-10-23 **18:59:12（北京时间）**恢复接单。先下载现役七个 Edge 及 Worker 源码、备份计费配置／订单／钱包批次／订阅／数据库函数，再在回滚事务中演练；临时阻止新计费和支付写入，确认活动任务为 0 后，原子应用 **0070–0074**。**0068 未应用**，旧余额与有效期逐条核对未变，两个历史 outcome_unknown 任务保持。新分类每成功图片 1 Bcoin；免费账号可购买算力，不再受旧免费分类每日 10 张限制，全站成本熔断及余额校验保留。

现役 Edge：`generate-proxy v41`、`generation-worker v32`、`understand-proxy v39`、`jev-proxy v8`、`entitlement v41`、`create-checkout v29`、`payment-webhook v30`。均下载实际源码与冻结候选逐文件一致，原 JWT 策略及其他 Edge 版本不变。理解代理首轮候选缺少 image-metadata.ts、打包未成功，补齐后部署 v39；未产生半成品活动版本。

Worker 基于现场现役 `971c1cb0…`（包含当天音轨修复）做最小覆盖，镜像 **`sha256:29f3e4b518be51aeae2ee3d7d994f2d5b5c6e7655151c45a63e7a4d87429ea0a`**；保留原 env、compose、其他模块，不带尚未部署的 GPT Image 源码。模型：Pro `doubao-seedream-5-0-pro-260628`、Lite `doubao-seedream-5-0-260128`、理解 Seed 2.0 Lite、复刻 Seed 2.0 Mini，真实模式保持。候选在 VPS 无网络容器中 **42 项测试通过**，上线后 running、restart=0。

验收：PGlite 财务与迁移回归、12 项 Deno（分类另补免费账号断言复跑 6 项）通过。生产隔离账号验证 6 个商品报价、签名权益、注册／每日不赠币、永久充值、预扣全退、入账／退款重放、Pro 不赠币、一次 7 天试用不延长及过期离线宽限、禁售 Studio、170 分层上限与超长标准理解拒绝。真实短文本理解 **1 Bcoin**、Pro 1K 生图 **10 Bcoin** 成功，重放同一任务，余额共减少 **11**；临时账号已删除，测试财务审计保留。未做本轮真实分层模型调用，分层 pixels／退差额由候选与数据库回归覆盖。

支付边界：创建订单仍为 **Mock、不收真实款**。本机未提供 Mock 回调签名密钥，入账／退款验证通过服务端原子 RPC 完成，不能称为支付渠道回调端到端验收。Cloud 视频三个档位保持 inactive，GPT／Flash 未启价，Agent 原预算和测试门控不变。

本轮仅上线 Cloud；**Windows 仍为 26.10.2301，Mac 与官网更新通道未切换**。桌面新增 Bcoin 文案、试用按钮和工作流原生门控源码待后续桌面发版；旧包的动态生图价格可通过权益刷新获得，固定文案不会随云部署更新。未修改官网页面；官网当前没有该方案的正式购买报价，仍处于 Beta 展示。

证据：`.tmp/bcoin-rollout-20261023/` 下 published.json、release-hashes.json、state-verified.json、sources-verified.json、smoke.json、real-generation.json、rollback/、worker-before.tar；财务快照只保留在本地私有证据中，不提交。VPS 备份 `/opt/bowerbird/deploy-backups/bcoin-20261023/`，旧镜像标签 `bowerbird/generation-worker:rollback-bcoin-20261023`。

回退不能直接把旧 Edge／Worker 套在新账本上：先暂停新计费，保留新价格快照、0070–0074 表列、永久充值及历史流水；已接受的新任务须由兼容新快照的 Worker 完成或按失败状态退款，禁止旧分层接口把 170 预扣全部结算。源码备份用于定向修复／兼容回退，不执行删列、重算旧余额或缩短新充值有效期。临时维护触发器已全部撤除。

上线后只读健康检查发现既有 TTL 清理缺陷：understand_jobs_check2／visual_profile_jobs_check2 要求 succeeded 的 result_text 非空，而旧清理代码将 result_text 置空；现场分别有 473／17 条过期成功记录未标记 deleted_at，最早于 8 月到期。该约束与清理 Edge 不在本轮改动中；真实新任务／扣费验收通过。自动审批拒绝主动调用 cleanup_expired（会删除过期对象并更新记录），因此仅查询约束与计数，没有执行额外清理或修改约束。证据 cleanup-readonly.json；此历史问题需独立修复和数据清理验收。

## 2026-10-22 后台用户管理已发布

仅定向应用 **0069**（0068 保持未应用），`code-admin` **v4** 已上线、JWT 开启，其他 Edge 保持。官网 `/admin/` 新增用户列表／搜索／测试账号筛选及资格授予／取消，复用服务端管理员标记并原子留审计。现役官网目录 `/opt/bowerbird/website-releases/20261022-user-admin`，基于并保留 `20261022-windows-26.10.2203`；仅更新 admin 三文件，账号网关、下载配置和更新通道未改。

真实临时账号 API、浏览器操作、权益刷新、幂等审计、越权／撤权、会员积分不变通过；临时账号已清理，审计保留。证据 `.tmp/user-admin-20261022/`；上线与回滚细节见 [用户管理](PRO-REDEMPTION.md#用户管理2026-10-22已上线)。旧 Edge 位于证据目录 `rollback/`；官网回滚切回 2203 并重启服务。未变官网文件使用硬链接克隆，后续修改须替换 inode，禁止原地写共享文件。未部署 Worker、桌面或 GPT 模型。

## 2026-10-22 分类 v6 与 Windows 26.10.2202 已发布

jev-proxy v6 已上线并下载核对全部依赖源码；matching_version=8 为 42%，无字段的旧客户端保留 30%，未知版本调用前拒绝。Windows 26.10.2202 包含 SQLite 0043/0044 与新版请求字段。13 项 Deno（含真实 handler 的新旧分流）、Rust 最终 652/0/21 和 14 组界面通过；线上未登录请求返回 401，未调用真实模型。原 0067 及五图计费保持，没有迁移或 Worker 部署，0068/GPT 保持未开放。旧 v5 源码备份及发布报告在 .tmp/release-windows-26.10.2202/cloud/；v5 不支持新门槛，新桌面仍在线时不直接回退。

## 42% 分类协议发布准备（2026-10-22，历史准备记录）

发布兼容补充：新版 judge 请求带 `matching_version=8`，云端采用 42%；已发布旧客户端未带字段仍用 30%，未知版本在推理前拒绝。版本字段参与现有请求哈希，重放不能换规则。部署先兼容云端、后新版桌面，无须强制所有客户端同时升级。13 项 Deno 包含真实 handler 的 35% 新旧分流及结算参数，Rust 检查请求字段。

仅部署 jev-proxy；不应用 0068 或其他待迁移项。现役 v5 已下载备份，候选依赖仅 index.ts/protocol.ts 与线上不同；token 账本与五图计费保持。证据及回滚源码 `.tmp/release-windows-26.10.2202/cloud/`。

## Cloud 补标签 token 计量（2026-10-22 已部署）

当前 `jev-proxy` 为 **v5**，数据库新增 **0067**。补标签先建立持久账本，再调用方舟；响应 usage 在标签校验前写入，独立保留，不随 24 小时响应清理删除。缺失或超时标记待核对，不能按零成本统计。部署顺序为定向应用 `0067_classification_usage.sql` → 部署 `jev-proxy`；无新 Secret、VPS 或桌面变更。重部署勿全量 push 其他待迁移项。

12 项 Deno 测试、隔离数据库回归及一次真实方舟补标签通过；生产核验输入 2103 / 缓存 0 / 输出 126 / 总计 2229 token，重复调用无新增账本，用户积分规则保持。证据及旧代理位于 `.tmp/classification-usage-20261022/`。回滚仅恢复其中 `rollback/` 的旧代理，保留 0067 和已保存数据；旧代理不再采集新用量。字段、缺失状态、核算与查询见 [分类专项](../../dev-doc/LOCAL-CLASSIFICATION.md#2026-10-22-cloud-补标签真实-token-账本已上线)。

## Jev 同步托管分类（2026-10-20 历史初次部署）

> 以下保留首次部署与五图一积分的历史证据，不是当前重部署步骤。10 月 23 日 Bcoin 已改为每张成功图片 1 Bcoin、无免费分类配额；当前迁移与验收以本文顶部 Bcoin 和 0075 状态为准，禁止回灌旧价格/免费额度。

0065/0066 已定向应用；`jev-proxy` v4 / `understand-worker` v21 已上线，Jev Secret 已配置。用户确认 `JEV_CLASSIFICATION_COST_MICROS=100000`（0.10 元/张保守成本预算，不是用户售价）。临时测试账号的 4 次真实 Jev + 1 次 Cloud 补标签验证了五张扣一积分及重复请求幂等；证据 `.tmp/classification-deploy-20261020/`。以下为当时执行顺序。

1. 审核并应用 `0065_classification_proxy.sql`、`0066_classification_no_rate_limit.sql`；不要直接对有其他待迁移内容的工作区执行未筛选的全量 push。
2. 在 Supabase Secrets 配置 `JEV_API_KEY` 和 `JEV_CLASSIFICATION_COST_MICROS`。后者为一次 Jev 判断加最坏一次 Cloud 补标签的保守人民币微元预算，必须根据实际供应商费用填写；不从客户端读取密钥，也不能以用户售价代替供应商成本。沿用 `DAILY_COST_LIMIT_CNY`、`FREE_CAPTION_DAILY_LIMIT`；分类不再读取 `RATE_LIMIT_PER_USER_PER_MIN`。继续使用方舟 Vision 配置，生产设置 `BOWERBIRD_CLOUD_MOCK=false`。
3. 部署 `jev-proxy`（用户 JWT + 内部 `requireUser`），再部署 `understand-worker --no-verify-jwt`。已有 worker 的 `cleanup_expired` 负责清理分类挂起请求和过期响应，不承担分类推理。每次新分类也会尝试清理。
4. 构建并重启新桌面后端后再启用客户端入口；旧后端仍要求本地 Jev Key。上线以同一测试账号验证第 1–4 张实际扣 0、第 5 张扣 1、跨批次累计、Jev/Cloud 混合、无法判断/失败/重复请求及 24 小时响应清理。

新接口在单次请求中同步完成 Jev 或补标签调用，不上传对象存储、不创建 worker 排队任务、不轮询。数据库只保留计费/幂等记录及 24 小时响应；图片只在请求内存中。一次图像流程先暂时预留 1 积分（并发请求各自预留），完成后实际扣 0 或 1 并释放余款。取消等待不撤回已经完成的云端结果，云端产生有效标签即算成功；不以客户端声明作为计费依据。挂起超过 10 分钟按未完成退还预留款；供应商成本预算不退回，避免失败重试绕过熔断。免费账号沿用云理解额度，失败/无法判断退还次数，补标签不重复扣次数。

线上与隔离验收详情见 `dev-doc/LOCAL-CLASSIFICATION.md`。当前成本参数为保守预算，需按后续实际供应商账单校准；分类每用户分钟限流已取消，当前代理传入 NULL 跳过分钟门控及计数。五图计费、免费每日额度和全站成本预算保留。0066 必须先于 v4 代理部署；旧代理和数据库函数备份位于 `.tmp/classification-no-rate-20261020/rollback/`，回退先恢复旧代理，再恢复旧数据库函数。

## GPT Image 2.5（2026-10-22 源码接入，未部署／未启价）

普通 Cloud 生图新增两个独立服务：`image_gpt25_sunburst` → `gpt-image-2.5-sunburst`，`image_gpt25_flare` → `gpt-image-2.5-flare`。使用现有 generation 队列、租约、产物上传与积分结算；本轮不改 Agent 的 `generate_image` 工具或本机 Codex 路线。模型与 `quality=high` 固定在 Worker，单任务生成一张 PNG。文本调用 `/v1/images/generations`，参考图调用 `/v1/images/edits` 的 JSON `images[].image_url`，支持七档比例和透明背景。自动比例在桌面无法推断时使用 1024×1024，明确比例按原比例输出、最长边不超过 1536。

**API key 填写位置：**

- 本地准备：现有 gitignored `apps/cloud/.env` 已预留 `OPENAI_API_KEY=`，在等号后填写；也可使用 `.env.local`，模板见 [.env.example](.env.example)。本地在 `apps/agent-worker` 目录启动时显式使用 `node --env-file=../cloud/.env src/cloud-generation/main.ts`（选择 `.env.local` 时相应改路径），该文件还须包含原有 Worker 配置。
- **线上实际生效位置：VPS `/opt/bowerbird/agent-worker/.env.generation`**，加入同名 `OPENAI_API_KEY`。两个模型共用一个有对应模型权限的 OpenAI API key；文件权限保持 `0600`。本地填写不会自动同步到 VPS。
- Compose 的 `env_file` 已加载该文件；更新 Worker 镜像后需重建容器使新环境生效。此 key 不用设置为 Supabase Secret，也不进入桌面、网页或 DSH 子进程。未配置时仅 GPT 两档在提交前失败，方舟保持可用。

上线顺序：

1. 同步新 Worker 源码并构建候选镜像，完成离线检查，填写 VPS key；部署时保留现役镜像与环境备份。
2. 应用 `0068_gpt_image_25.sql`。迁移创建两条 `active=false / unit_cost=0 / pricing_ready=false` 的档位；只迁移不会把未定价模型开放给用户。
3. 分别确认 Sunburst / Flare 的每张积分价格，再在同一更新中设置各自 `unit_cost`（正整数）、`parameters.pricing_ready=true`、`active=true`，增加 `pricing_version` 并更新 `updated_at`。数据库约束拒绝零价或未确认价格直接启用。测试中的 17/18 分仅为隔离夹具，不是产品价格。
4. 刷新账号权益后，桌面现有动态 provider 列表会显示两项，key 分别为 `bowerbird-cloud-image_gpt25_sunburst` / `bowerbird-cloud-image_gpt25_flare`；无需为此修改桌面选项。完成真实生成、参考图编辑与单次扣费验收后记录部署证据。

OpenAI 明确拒绝参数／权限／配额时沿失败回滚处理；网络中断、408/5xx、无效成功响应或产物上传失败保留 `outcome_unknown`，不自动重发或退款。回滚时先停用两档、等待在途 GPT 任务结算，再恢复旧 Worker，避免旧 Worker 将新 service 当方舟默认档处理；保留迁移与账本。

离线验证（仓库根目录；不加载真实 key、不访问模型）：

```powershell
node --test apps/agent-worker/src/cloud-generation/*.test.ts
node --test --test-name-pattern="passes only the loopback model proxy" apps/agent-worker/src/harness/node-dsh-acp-port.test.ts
node apps/cloud/scripts/gpt-image-db.test.mjs <本地PGlite目录>/dist/index.js
```

协议依据：[OpenAI Images generation](https://developers.openai.com/api/reference/resources/images/methods/generate)、[Images edits](https://developers.openai.com/api/reference/resources/images/methods/edit)。

本轮验证：35 项 cloud-generation 测试、DSH 环境白名单单测、Worker 完整 TypeScript、桌面动态档位映射及 PGlite 计费回归通过。完整 DSH port 套件中的两项生命周期测试受当前 Windows `symlink EPERM` 阻挡；密钥隔离使用不创建链接的 `buildDshChildEnvironment` 测试验证，未改动该运行时。

2026-10-22 11:49（北京时间）本地真实访问：直连超时，经系统代理后 `GET /v1/models/gpt-image-2.5-sunburst` 与 Flare 对应查询均为 200。使用新增 provider 的实际请求／解析代码分别提交一次 high / 1024×1024 生图，两次均为 `429 / credit_balance_exhausted / insufficient_quota`，未返回图片或 usage，无自动重试。Sunburst 请求 ID `req_5d0c811b4a0d44889760e4ff03c53063`，Flare `req_c1285a5d68c6471abebac135e1d7dd82`。证据及不含密钥的测试脚本位于 `.tmp/gpt-image-real-20261022/{access.json,generation.json,probe.mjs,generate.mjs}`。本次直接测试 OpenAI API，未走 Bowerbird 积分或生产任务队列；不能推断供应商费用为零。待补足 OpenAI API 额度后继续真实出图验收，线上仍未部署／启价。

## 需要手工做的事（按顺序）

### 1. 安装 Supabase CLI

任选其一：

- **npx**（无需全局安装）：
  ```bash
  npx --yes supabase@latest --version
  ```
- **Scoop**（Windows）：
  ```powershell
  scoop install supabase
  ```
- **Homebrew**：
  ```bash
  brew install supabase
  ```

验证：
```bash
npx --yes supabase@latest --version
```

下文的 `supabase ...` 命令在未全局安装时可统一替换为 `npx --yes supabase@latest --agent no ...`。

### 2. 登录并链接项目

```bash
npx --yes supabase@latest --agent no --output-format text login
# 会打开浏览器授权，授权后回终端
npx --yes supabase@latest --agent no link --project-ref <你的-project-ref>
```

`<project-ref>` 在 Supabase 项目 Settings → General → Reference ID。

### 2.1 配置 Auth 回调 URL（托管项目必须手工同步）

打开 Supabase Dashboard → Authentication → URL Configuration：

1. 在 **Redirect URLs** 添加 `bowerbird://auth/callback**`（桌面 PKCE 回调会附带动态 `state` 查询参数，不能只填无查询串的精确地址）。
2. 本地官网开发再添加 `http://127.0.0.1:5173/**` 与 `http://localhost:5173/**`。
3. 官网上线后，把正式 HTTPS origin 设为 **Site URL**，并把同一 origin 加入 Redirect URLs。
4. Magic Link 邮件模板的按钮应使用 `{{ .ConfirmationURL }}`；若自定义模板直接使用 `{{ .SiteURL }}`，代码传入的 redirect URL 不会生效。

未命中 Redirect URLs 时，Supabase 会回退到 Site URL；控制台默认值通常是 `http://localhost:3000`，表现为邮件链接验证后跳到无法访问的本机地址。
Windows 用 `tauri dev` 验收时，桌面端会在 debug 环境运行时注册 `bowerbird://`；安装包则由系统安装过程注册。

> Supabase 内置 SMTP 仅供试用，整个项目最多发送 2 封 Auth 邮件/小时；这与 OTP 接口的 60 秒单邮箱冷却、30 次/小时额度是不同层级。需要持续联调或对外发布前，应在 Authentication → Emails → SMTP Settings 配置自定义 SMTP。

### 3. 推送数据库迁移

```bash
cd apps/cloud
npx --yes supabase@latest --agent no db push --dry-run
# 只审阅待迁移列表，不直接全量 push；按本次发布清单定向应用并登记迁移。
# 当前 0068 未应用，0075 尚待部署，不可因补齐历史编号而自动执行。
```

上面 dry-run 仅列出差异。未加 dry-run 的全量 push 会执行待迁移文件，不能用于当前有意保留编号空洞的部署。以下为历史依赖关系，并非当前完整迁移上限：早期 Agent Runtime 要求至少到 `0039_agent_clarification_answer.sql`。`0010` 必须先于新版 `generate-proxy` / `understand-proxy`；`0011` 必须先于新版 `entitlement` / `generate-proxy` / `understand-proxy`；`0015` 必须先于异步版 `generate-proxy`、`generation-worker` 与 VPS consumer；`0019` 必须先于异步版 `understand-proxy`、`understand-worker` 与 VPS understand consumer；`0028`–`0030` 必须先于支持 Codex/即梦本机生图停车交接的链路；`0031`/`0032` 必须先于文本 usage 可信计量和定时 TTL 清理版 `agent-worker`；`0033`/`0034` 必须先于 Agent 账单 marker 与原子容量闸版 `entitlement` / `agent-run`；`0035` 负责过期未租约 parked Run 的原子取消，`0036` 负责生产/测试监控样本隔离，`0037`/`0038` 修复已部署早期迁移遗留的 Codex Run、本机任务与 usage provider 数据库约束，`0039` 原子应用有限澄清答案并使旧计划审批失效。统一 Agent 进入多图片最终结果版本前，必须先应用 `0053_unified_agent_multi_final_results.sql`，使数据库终态结算与 Edge 的多 `final_result` 策略一致；legacy Skill 仍要求唯一最终结果。

### 4. 部署 Edge Functions 并注入 Secrets

以下为入口与配置参考；每次只部署发布清单涉及的函数与 Secret，不整段重放。新建 Agent 仅支持 unified DSH，Edge/Worker 两侧闸门见 [Runbook](../agent-worker/UNIFIED-HARNESS-RUNBOOK.md)。生图模型只配置在 VPS；同步理解与 Jev 补标签仍需要 Edge 方舟 Vision 配置。

```bash
# 部署函数
supabase functions deploy generate-proxy
supabase functions deploy generation-worker --no-verify-jwt
supabase functions deploy understand-proxy
supabase functions deploy understand-worker --no-verify-jwt
supabase functions deploy entitlement
supabase functions deploy create-checkout
supabase functions deploy payment-webhook
supabase functions deploy agent-run
supabase functions deploy agent-worker --no-verify-jwt
supabase functions deploy visual-profile
supabase functions deploy visual-profile-worker --no-verify-jwt
supabase functions deploy wechat-login --no-verify-jwt

# 注入 secrets（从 .env 读取；只上传一次，函数运行环境持有）
supabase secrets set SUPABASE_URL=$SUPABASE_URL
supabase secrets set SUPABASE_PUBLISHABLE_KEY=$SUPABASE_PUBLISHABLE_KEY
supabase secrets set SUPABASE_SECRET_KEY=$SUPABASE_SECRET_KEY
supabase secrets set ARK_API_KEY=$ARK_API_KEY
supabase secrets set ARK_BASE_URL=$ARK_BASE_URL
supabase secrets set ARK_VISION_MODEL=$ARK_VISION_MODEL
supabase secrets set ALLOWED_ORIGINS="https://bowerbird.cn,http://127.0.0.1:5173,http://localhost:5173"
supabase secrets set DAILY_COST_LIMIT_CNY=500
supabase secrets set COST_CNY_PER_CREDIT=0.047
supabase secrets set PROXY_TIMEOUT_MS=140000
supabase secrets set RATE_LIMIT_PER_USER_PER_MIN=60
supabase secrets set AGENT_GLOBAL_ACTIVE_LIMIT=100
supabase secrets set BOWERBIRD_CLOUD_MOCK=false
supabase secrets set GENERATION_WORKER_TOKEN=$GENERATION_WORKER_TOKEN
supabase secrets set UNDERSTAND_WORKER_TOKEN=$UNDERSTAND_WORKER_TOKEN
supabase secrets set AGENT_WORKER_TOKEN=$AGENT_WORKER_TOKEN
supabase secrets set VISUAL_PROFILE_WORKER_TOKEN=$VISUAL_PROFILE_WORKER_TOKEN
supabase secrets set BOWERBIRD_PAYMENT_MOCK=true
supabase secrets set SUPERUN_WEBHOOK_SECRET=$SUPERUN_WEBHOOK_SECRET
supabase secrets set WECHAT_APP_ID=$WECHAT_APP_ID
supabase secrets set WECHAT_APP_SECRET=$WECHAT_APP_SECRET
supabase secrets set WECHAT_REDIRECT_URI=$WECHAT_REDIRECT_URI
```

> ⚠️ 目前 `.env` 里 `BOWERBIRD_CLOUD_MOCK=false` 已开启真实方舟；`BOWERBIRD_PAYMENT_MOCK=true` 保持 Mock 支付，**不要**提前改 false。

### 4.0 Entitlement 非对称签名（P9：7 天离线 Pro 宽限）

```bash
# 1) 生成密钥对（脚本会输出 secrets set 命令与桌面构建公钥）
node apps/cloud/scripts/gen-entitlement-keypair.mjs

# 2) 私钥进 Edge Secret（值即脚本输出的 ENTITLEMENT_SIGNING_KEY=...）
supabase secrets set ENTITLEMENT_SIGNING_KEY=<base64 PKCS#8 DER>

# 3) 公钥进桌面构建：追加到 apps/cloud/.env(.local)（本地构建 build.rs 自动读取）
#    BOWERBIRD_ENTITLEMENT_PUBKEY=<base64 原始 32 字节>，官方构建则注入构建环境同名变量

# 4) 重新部署 entitlement（此后响应 signature_version=1 + Ed25519 签名）
supabase functions deploy entitlement
```

验收：桌面登录后 `entitlement.json` 缓存含非空 `signature`；断网重启 app，权益面板仍显示 Pro/Studio（Fresh/Grace），7 天后降级 free。未配置 Secret 时函数自动回落 `signature_version=0`（在线可信、无离线宽限），不会报错。轮换 = 换密钥对 + 同步换桌面内置公钥发版；旧签名验签失败自动降级，用户在线重同步即可。

`generation-worker` / `understand-worker` / `agent-worker` / `visual-profile-worker` 必须使用 `--no-verify-jwt` 部署，因为 VPS 使用专用 Worker Token 而不是用户 JWT；Function 内部会常量时间校验各自的 `GENERATION_WORKER_TOKEN` / `UNDERSTAND_WORKER_TOKEN` / `AGENT_WORKER_TOKEN` / `VISUAL_PROFILE_WORKER_TOKEN`。VPS 只持这些 Token、DeepSeek 与方舟 Key，绝不能持 Supabase secret/service-role。

`understand-proxy` 由 `UNDERSTAND_ASYNC` 控制双模式，当前部署保持 `true`。首次迁移时曾按函数 → VPS → 兼容桌面 → 开关的顺序上线；这不是更新现有部署时关闭开关的要求。同步理解 adapter 仍服务兼容模式及 Jev 补标签，必须保留；已无调用的 Edge 同步生图 adapter 已移除。

### 4.1 部署 VPS Worker（生图、理解、Agent、视觉规范四类消费者）

把 `apps/agent-worker/{Dockerfile.unified-harness-candidate,compose.generation.yml,src,scripts}` 部署到 `/opt/bowerbird/agent-worker`，把 `spikes/unified-agent-harness-u1/profiles/bowerbird-u1` 部署到 `/opt/bowerbird/dsh-profile`，并在首次安装时创建权限 `0600` 的 `.env.generation`。更新现有部署时保留服务器配置与已验收 test-only 闸门；下面关闭闸门的模板不能覆盖现役 env。仓库内 Compose 默认使用相对 Profile 路径；VPS 扁平目录必须通过同一 env 文件显式覆盖 build context：

```dotenv
GENERATION_CONTROL_URL=https://<project-ref>.supabase.co/functions/v1/generation-worker
GENERATION_WORKER_TOKEN=<与 Supabase Secret 完全一致的高熵随机值>
GENERATION_WORKER_ID=lighthouse-guangzhou-1
ARK_API_KEY=<方舟 Key>
ARK_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
ARK_IMAGE_MODEL=<Seedream Pro endpoint id（image_hd 与 image_fast 档共用 + 未知档兜底）>
ARK_IMAGE_MODEL_LITE=<Seedream Lite model id（image_lite 与遗留 image_sd 档；官方 Lite 即标准版 doubao-seedream-5-0-260128）>
ARK_IMAGE_SIZE=2K
BOWERBIRD_CLOUD_MOCK=false
GENERATION_POLL_INTERVAL_MS=2000
GENERATION_HEARTBEAT_INTERVAL_MS=30000
UNDERSTAND_CONTROL_URL=https://<project-ref>.supabase.co/functions/v1/understand-worker
UNDERSTAND_WORKER_TOKEN=<与 Supabase Secret 完全一致的高熵随机值>
UNDERSTAND_WORKER_ID=lighthouse-guangzhou-1
# 理解 Worker 每个进程默认并发消费 4 个任务，可按 VPS 容量设置为 1–16。
UNDERSTAND_CONCURRENCY=4
AGENT_CONTROL_URL=https://<project-ref>.supabase.co/functions/v1/agent-worker
AGENT_WORKER_TOKEN=<与对应 Edge Secret 一致的独立高熵随机值>
AGENT_WORKER_ID=lighthouse-guangzhou-1
AGENT_HEARTBEAT_INTERVAL_MS=20000
AGENT_WORKSPACE_ROOT=/workspaces
DEEPSEEK_API_KEY=<DeepSeek Key>
DEEPSEEK_BASE_URL=https://api.deepseek.com/v1
DEEPSEEK_MODEL=deepseek-chat
VISUAL_PROFILE_CONTROL_URL=https://<project-ref>.supabase.co/functions/v1/visual-profile-worker
VISUAL_PROFILE_WORKER_TOKEN=<与对应 Edge Secret 一致的独立高熵随机值>
VISUAL_PROFILE_WORKER_ID=lighthouse-guangzhou-1
ARK_VISION_MODEL=<豆包 Vision endpoint id>
ARK_REPLICATION_VIDEO_MODEL=doubao-seed-2-0-mini-260428
ARK_REPLICATION_TEXT_MODEL=doubao-seed-2-0-mini-260428
RENDERER_URL=http://html-renderer:3917
RENDER_INTERNAL_TOKEN=<与 html-renderer .env.renderer 完全一致的高熵随机值>
BOWERBIRD_DSH_BUILD_CONTEXT=/opt/bowerbird/dsh-profile
BOWERBIRD_CLOUD_SHARED_BUILD_CONTEXT=/opt/bowerbird/cloud-shared
BOWERBIRD_UNIFIED_AGENT_DSH_ENABLED=false
BOWERBIRD_CONTROLLED_IMAGE_EDIT_DSH_ENABLED=false
BOWERBIRD_DSH_MODEL=deepseek-flash
```

```bash
cd /opt/bowerbird/html-renderer
cp .env.renderer.example .env.renderer
chmod 600 .env.renderer
# 生成至少 32 字节随机 token，填入 .env.renderer；同一值也填入 agent-worker/.env.generation
sudo docker compose -f compose.renderer.yml up -d --build

cd /opt/bowerbird/agent-worker
sudo docker compose --env-file .env.generation -f compose.generation.yml up -d --build
sudo docker compose --env-file .env.generation -f compose.generation.yml ps
sudo docker compose --env-file .env.generation -f compose.generation.yml logs --tail 50
```

`html-renderer` 只连接 `internal: true` 的 `bowerbird-internal` 网络，无宿主端口和公网出口；Worker 同时连接默认出站网络与该内部网络，通过固定 `RENDERER_URL` 调用。先启动 renderer 创建内部网络，再启动 Worker。两个 env 文件中的 `RENDER_INTERNAL_TOKEN` 必须一致且权限为 `0600`，不得写入仓库或日志。

Worker 容器不映射入站端口、只读根文件系统、非 root、丢弃全部 capabilities，并限制 1536 MiB 内存、1.75 CPU、256 PID、256 MiB workspace tmpfs 与 10 MiB × 3 JSON 日志。容器入口为 `src/main.ts` 组合入口：按 `GENERATION_CONTROL_URL` / `UNDERSTAND_CONTROL_URL` / `AGENT_CONTROL_URL` / `VISUAL_PROFILE_CONTROL_URL` 是否配置分别启动生图、理解、Agent 与视觉规范四个消费循环，互不阻塞。方舟同步请求（生图与理解）不设置 120/135 秒主动终止；等待期间每 30 秒向 Bowerbird 控制面续租。Agent 循环每 10 分钟运行 TTL/orphan 清理并输出不含用户内容的控制面与磁盘健康指标；可在运维端运行 `node apps/cloud/scripts/check-agent-runtime-health.mjs` 做阈值探测。

视频 Worker 镜像安装 `ca-certificates` 与 `ffmpeg`（包含 `ffprobe`），并从 `cloud-shared` 构建上下文复制 `video-contract.ts`、`task-authorization.ts`、`layer-contract.ts`、`image-metadata.ts`、`replication.ts`、`bcoin-text.ts` 到 `/cloud/supabase/functions/_shared/`，保持源码跨包导入路径。VPS 上将仓库 `apps/cloud/supabase/functions/_shared/` 中这六个文件同步到 `/opt/bowerbird/cloud-shared/`；不得把包含 `.env` 的整个 Cloud 目录当作构建上下文。直接调用 `docker build` 时也要传 `--build-context cloud-shared=<上述目录>`。生产 `/tmp` 为有界 640 MiB，覆盖单个 500 MiB 视频探测文件；其他 CPU/内存/PID 限制不变。候选镜像需在无网络、只读根目录和可写 `/tmp` 下运行 `node /app/scripts/video-readonly-probe.mjs`，核验生产入口导入及真实合成 MP4 探测；加 `--max-size` 用合法 MP4 free box 检查 500 MiB 上限（采用 640 MiB /tmp 和原 1536 MiB 内存限制），不调用模型或替代真实下载/并发验收。视频上线同时需要 `0058` 迁移和 `generate-proxy` / `generation-worker`；迁移默认不启价，价格须另行确认。

#### VPS 全量发布健康巡检

[巡检脚本](scripts/check-vps-release-health.mjs)从同目录读取 `check-agent-runtime-health.mjs`，并复用 `wechatpay-maintenance.mjs` 的 `previousChinaDay`。使用既有授权的 Agent 巡检配置，仅需 `AGENT_CONTROL_URL`（或 `SUPABASE_URL`）和 `AGENT_WORKER_TOKEN`。Docker 采集定位本机 `/var/run/docker.sock` 与现役 `agent-worker-generation-worker-1`。

- `root_disk`、`bowerbird_disk`、`docker_disk` 记录目标卷的总量、剩余字节和使用率。任一卷使用率达到 85% 或可用空间低于 5 GiB 时告警。三个路径共用卷时按一个卷核算。
- `worker` 读取状态、累计重启数、OOM 标志和 `unless-stopped` 策略。`worker_tmpfs` 分别采集 `/tmp`、`/workspaces`、`/dsh-runtime` 的实际挂载和占用，挂载缺失或使用率达到 90% 时告警。
- `agent_queue` 沿用 `agent-worker` 的只读指标和原阈值，报告队列深度、最老等待、活动 Run、过期租约、TTL 积压及触发的阈值名称。其他消费者的积压和有效并发需在单独容量回执里分别核对。
- `payment_reconcile`、`payment_bill` 读取现有 timer、service result 和对应日志。分钟补偿需在最近 5 分钟有成功回执。日账在北京时间 10:45 起需有昨日账单 `matched` 且零差异的回执。最新 `ok:false`、服务异常或回执过期时告警。输出保留固定状态、异常计数和回执时间。

每次只输出一条 `vps_release_health` JSON。退出码 `0` 表示已采集且无告警，`1` 表示有告警，`2` 表示有采集项无法核验。现有监控可消费退出码和 `alerts` 字段。本机隔离回归可运行 `node --test apps/cloud/scripts/check-vps-release-health.test.mjs`。

[systemd 服务](ops/bowerbird-vps-release-health.service)使用 `/usr/bin/node` 直接执行 oneshot，上限 180 秒。配套 [timer](ops/bowerbird-vps-release-health.timer) 每 5 分钟触发一次，允许 10 秒调度误差，恢复后补跑一次错过的触发。服务将报告写入标识为 `bowerbird-vps-release-health` 的 journal，状态码 1 和 2 均保留为系统服务失败，`ExecMainStatus` 可以区分二者。Agent 环境文件缺失时仍保留其他采集结果，Agent 项记为无法核验。服务启动失败或超时也由监控按单元失败处理，此时可能没有 JSON。

现役预检发现主机没有静态 `bowerbird` 账号，尚无已验证且能直接读取 Docker 和 journal 的低权限身份。候选使用 `root` oneshot，清空额外的 Linux capabilities，禁止进程提权，操作限于固定巡检脚本。Docker socket 按特权接口管理，文件系统只读设置只约束服务本身的挂载空间。部署确认须包含运行身份。现役 `/usr/bin/node` 为 Node 18，配置由 systemd `EnvironmentFile` 注入。

已确认部署使用独立的 `/opt/bowerbird/vps-release-health/`，目录用 `root:root`、`0755`，文件用 `root:root`、`0644`。放入本轮核验的 `check-vps-release-health.mjs`、`check-agent-runtime-health.mjs`，从现役 `/opt/bowerbird/wechatpay/wechatpay-maintenance.mjs` 复制同名文件到该目录。副本与现役原件字节相同且导出 `previousChinaDay`。运维从既有授权配置准备 `/etc/bowerbird/agent-health.env`，文件为 `root:root`、`0600`。

以 `root:root`、`0644` 安装两个单元到 `/etc/systemd/system/`。状态码 1 或 2 会让手动启动命令返回失败，继续读取单元状态和 journal 分类，核验采集项与现役状态相符后再启用 timer。

```sh
sudo systemd-analyze verify /etc/systemd/system/bowerbird-vps-release-health.{service,timer}
sudo systemctl daemon-reload
sudo systemctl start bowerbird-vps-release-health.service
systemctl show bowerbird-vps-release-health.service -p Result -p ExecMainCode -p ExecMainStatus
sudo journalctl -u bowerbird-vps-release-health.service -n 10 --no-pager -o cat
sudo systemctl enable --now bowerbird-vps-release-health.timer
systemctl list-timers --all bowerbird-vps-release-health.timer
```

首次执行应核对所有预期检查已有结果，另逐项核对 Worker 的三处 tmpfs。采集项缺失时先保留 timer 为禁用，分析只读回执。采集结果完整且告警与现役状态相符后启用 timer，再核对一次实际的五分钟定时回执。

现役预检已确认 `/usr/bin/node` 的 `fetch`、`AbortSignal.timeout` 和 `Object.hasOwn` 可用，现役微信维护模块导出 `previousChinaDay`。Agent 巡检环境可在目标机从当前 Worker 配置中只选取 `AGENT_CONTROL_URL`、`AGENT_WORKER_TOKEN` 两个字段，核对固定 HTTPS 项目和 `agent-worker` 路径后写入独立的 root `0600` 环境文件。核验回执只记录字段是否匹配。部署文件、环境文件及单元的目标路径在预检时尚未占用。

回退先通过 `sudo systemctl disable --now bowerbird-vps-release-health.timer` 停止排程，并确认该 oneshot 已退出。对照本次文件哈希及路径，只将本次新增的两个单元、专用脚本目录和专用环境文件移出加载路径，保存在仅 root 可读的本机停用目录。随后 `systemctl daemon-reload`，核对 timer 已停止及原 Worker、微信维护单元状态。部署前已有的文件需单独核对归属，有不同版本或用途时保留现场。

现役巡检交付到本机 journal。若目标机已有获批接收端，沿现有 journal 规则订阅该标识，或用 `OnFailure` drop-in 接到已批准的转发单元。转发仅取健康事件、检查时间、状态、告警名称和进程状态码。用合成告警分别验证 `attention` 和 `incomplete` 确实送达，健康事件不触发通知，并记录接收端、发送与接收时间和回执。现役只确认本机 rsyslog 已启用，外部接收端和真实告警送达待验证。

**2026-11-21 现役部署与定时验收。** 用户确认后原子安装独立脚本目录、Agent 环境和 systemd 单元。目标 `/usr/bin/node` 为 v18.19.1。脚本目录为 `root:root 0755`，下列五个文件为 `root:root 0644`，Agent 环境为 `root:root 0600`。现场 Node 语法及 `systemd-analyze verify` 通过。

| 文件 | 现役 SHA-256 |
|---|---|
| `check-vps-release-health.mjs` | `841d8af98f7460f87ec6abf899c78576772d4fbc6999a51cbfe8a400f9fdf2be` |
| `check-agent-runtime-health.mjs` | `d3447cf90a3c86023e3b2f4f019d341556e8eab198b77eb1a62466de46b6c296` |
| `wechatpay-maintenance.mjs` 巡检副本 | `0fbb6236a41d5b51d4b42e68e76d7f0aae328b48157cf89b5b1300ed8a96c6d2` |
| `bowerbird-vps-release-health.service` | `dc56b3bbcc7b6722517c9ab755e081e20aadca4af5d7c0d09a291abb46f5ec6a` |
| `bowerbird-vps-release-health.timer` | `ba03132c45c4671d992e7f8343a201042356b9e2f56fc41393d28c77cf25b13e` |

- 北京时间 00:16:01.780 手工采集，八项检查和三处 tmpfs 齐全，`status=ok`、退出码 0、无告警。00:18:08 启用 timer，首次未来日历点为 00:20:00。
- 首次定时启动 00:20:00，00:20:03 退出，journal 回执时间 00:20:03.424，调用与手工采集不同。八项检查和三处 tmpfs 齐全，`status=ok`、退出码 0、无告警。根卷使用率 74%，可用 13,498,073,088 字节。Agent 队列深度、最老等待、活动 Run、过期租约及两项 TTL 均为 0，微信分钟补偿和日账均为当前有效回执。计时器核验为 `active/enabled`，下次 00:25:00。
- 现役 manager 读回 `Type=oneshot`、`User=root`、180 秒启动超时、`NoNewPrivileges=yes`、空 `CapabilityBoundingSet`、`PrivateTmp=yes`、`ProtectHome=yes`、`ProtectSystem=strict`。此次线上验收覆盖定时执行和采集。混合任务负载、恢复目标和外部告警送达待验证。

第五轮复审后，在 WSL 的临时 systemd 用户单元用合成状态验证 `OnFailure`。`attention`（退出 1）和 `incomplete`（退出 2）各触发一次本地处理器，处理器读到对应退出码及原调用 ID。`ok`（退出 0）未触发处理器。三条事件在本机 journal 读回，临时单元已清理。生产接收端待确认。

2026-11-20 在本机 Ubuntu 隔离目录以 `0644` 校验两个单元，`systemd-analyze verify` 通过，连续三个日历触发点相隔 5 分钟。Ubuntu Node 22 的巡检和微信维护 12 项隔离回归通过，覆盖健康、异常、采集缺失和日志脱敏。

磁盘空间不足时，运维人员可以单独盘点体积与可能回收的暂存项：

```sh
du -x -h --max-depth=1 /opt/bowerbird/website-releases
du -x -s -h /opt/bowerbird/deploy-backups /opt/bowerbird/agent-worker/dsh-sessions
find /tmp -xdev -mindepth 1 -maxdepth 1 -type d -name 'bowerbird-release-windows-*' -mtime +7 -print
docker --host=unix:///var/run/docker.sock system df
```

依照[既有磁盘清理回执](#2026-10-24-vps-磁盘清理已完成)，只将已核对 SHA-256 的重复暂存文件、已确认可重新生成的构建缓存列入待审批清单。官网现役与批准的回滚目录、独有资产、Worker 回滚镜像、部署备份及持久 DSH 会话列为保留项。空间回执记录同一挂载点前后 `df` 的可用字节，Docker 的共享层估算单列。

发布门禁另需目标机实际回执。先采集巡检状态，然后在经授权的隔离环境验证批准负载下的队列最老等待、内存及 tmpfs 峰值、OOM 和重启计数。容灾回执应记录备份范围与时间，在独立环境按既有回退路径恢复官网、Worker 和持久会话，核验原任务可恢复及实际耗时。运维接收渠道、现役指标、并发容量和恢复结果待对应环境验证。

2026-11-20 22:13（北京时间）现役 SSH 只读抽查。根、Bowerbird 与 Docker 共用卷，使用率 74%，可用约 12.52 GiB。Worker running、重启 0、OOM 标志为 false，三处 tmpfs 声明 640／256／32 MiB，renderer healthy。两个微信维护 timer 均 active，分钟补偿服务成功；日账服务最近于 22:11:45 以状态码 1 退出，处于自动重试。尚无实际 tmpfs 峰值、有效并发容量、告警送达及容灾回执。巡检候选与维护回归 10 项通过。

2026-11-20 23:28 至 23:30（北京时间）补做现役只读采样。Worker 实际挂载的 `/tmp`、`/workspaces`、`/dsh-runtime` 容量依次为 640、256、32 MiB，三个挂载在采样时的已用空间均为 0 KiB，renderer 为 healthy。Agent 控制面的队列深度、最老等待秒数、活动任务、过期租约、TTL 任务及工件均为 0。此次为空载单点采样，后续定时执行证据见上文，混合负载峰值和告警送达仍待验收。

##### Worker 与官网隔离演练

1. 使用已授权的隔离 staging。冻结 Worker 和 renderer 镜像 digest、官网版本与 `cloud-routes.json`，对齐 Compose 的 CPU、内存、PID 与 tmpfs 限制。先启动 renderer，再启动 `compose.generation.yml`，使用 staging 的 Supabase、存储、账号和 Worker 凭据。将既有 `*_CONTROL_URL` 指到 staging 控制面，模型请求使用隔离样本和测试上游。先各跑一条图片、理解、Agent、视觉规范及 DSH 对话，再按批准的放量目标逐级增加混合并发，包含短文本、长文本、小图、多参考图和当期最长视频或音轨。每级记录实际提交速率、完结量、队列最老等待、租约、错误分类与资源峰值，记录达到预定停测阈值的第一级。
2. 在 staging 官网已受理合成任务后，停止 staging 官网的 `bowerbird-website.service`，保持 Worker 与 staging Edge/Storage 连接。用运维探针通过既有 Worker 控制面和测试账号按原任务身份查状态，确认已经排队的任务能领取并交付。检查官网恢复后客户端可沿原网关按原身份取回。再反向停止 staging Worker，核对官网静态及账号路由仍响应、已受理任务保持原身份且可等待 Worker 恢复。此处旁路只用于 staging 运维探针。正式客户端继续使用[既有网关及原单恢复契约](../../dev-doc/CLOUD-TRANSPORT.md)。
3. 演练 DSH 原生续聊转移时先使用合成账号完成一轮并记录其最后成功的 job ID。停止新增并排空活动轮次后，先停止来源 staging Worker，再归档 `compose.generation.yml` 映射到 `/dsh-sessions` 的宿主持久目录。以私有传输路径复制归档，校验 SHA-256、恢复至空的目标 staging 目录，并核对 `1000:1000` 和 `0700`。沿用原 staging 控制面与会话键，同一会话卷只允许一个 Worker 写入。目标先挂载并校验，再启动 Worker。按原 job ID 或幂等键取回旧轮次，再在同一会话发起新轮次验证续聊。归档和会话正文留在 staging 私有环境，回执只留快照时间、归档哈希与验证结果。[持久卷契约](../agent-worker/README.md#dsh-云端原生会话2026-11-13vps-worker-已切换)
4. 在演练回执记录故障注入、可再次受理、原任务可取回和原会话续聊成功的时间。RTO 从故障注入算到相应链路恢复，RPO 根据故障时最后成功回合与恢复后最后可续回合之间的时间差和缺失轮数记录。核验官网旧版本在恢复 `current` 前仍支持本批客户端所需网关路由，Worker 回滚镜像与 staging 控制面协议兼容。回到来源前冻结新增、排空活动轮次，再停止目标 Worker。如果目标已写入成功回合，用同样的冻结与校验流程把当前卷交还来源后再启动，确保只有一个写入者。回退后复查官网健康、原任务可取回、原 DSH 会话可续、重放保持单次结算。上述步骤和目标值须在 staging 留证，作为后续发布的验收回执。

##### 2026-11-20 本机隔离演练

本机演练使用真实 Cloud 网关代码、独立 Worker 子进程和模拟控制面。Worker 未启动时网关可受理，网关停机后 Worker 可处理已受理的合成任务，网关恢复后按原键查询与重放，始终保留同一任务。Linux 临时目录使用真实 DSH 会话目录代码，三个独立进程依次验证源卷、按 SHA-256 校验后的目标卷和带最新回合的回退卷，三轮合成状态均可读取，目录权限为 0700。演练使用本机合成数据及模型桩。[本机演练脚本](../../.tmp/ga-local-rehearsal.mjs)

Ubuntu WSL 通过临时 systemd scope 复跑同一演练，设置 1.75 CPU、1536 MiB 内存、256 PID。资源限制与现役 Worker 的对应配置对齐，回放和两次会话卷传输均通过。

追加离线回归覆盖 39 项网关、巡检和恢复证据检查。隔离 PostgreSQL 复核了图片、理解、视觉和对话分桶。合成音轨通过真实 Edge／Worker 入口的跨进程恢复和单次结算验证。仓库钉版 DSH／ACP 与本机模型桩的 9 项会话联调通过，覆盖原调用、租约中断、工具回执和截止时间。单次 500 MiB 合成视频通过 FFmpeg 探测。当前暂无独立 staging，目标机的混合任务容量、队列等待、资源峰值、RTO／RPO 和告警送达仍待实测。

##### 2026-11-21 本机混合容量与恢复采样

北京时间 00:57，在 Ubuntu WSL、Node 22.22.1 上复跑。每档单独使用 systemd 临时单元，以 UID 1000 执行，环境只保留 PATH、HOME、TMPDIR，网络命名空间只有 loopback。回读 `cpu.max=175000 100000`、`memory.max=1610612736`、`pids.max=256` 和 `/tmp` tmpfs 671088640 字节。官网使用实际 Cloud 代理，独立子进程分别执行真实对话 Worker 的 `processChatJob` 及 renderer 的 PNG 解码、裁切、重编码和临时落盘。鉴权固定等待 12 ms，Edge、任务队列、控制面、存储下载和模型均在本机注入合成实现。

每档预热一次后共提交 60 条，不重试。4 KiB 短文本、512 KiB 长文本和 1800×1200 PNG 各 20 条，裁图输出 1280×840。并发数指同时在途的官网请求。完结速率从第一条提交计至最后一条已受理任务完结，尾延迟只统计成功受理并执行的任务。

| 并发 | 提交／受理／完结 | 网关 429 | 完结 / 秒 | 等待队列峰值 | 网关 P95 ms | 排队 P95 ms | 端到端 P95 ms | CPU 秒／节流周期 | 内存峰值 MiB | tmpfs 峰值 MiB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 60／60／60 | 0 | 11.15 | 17 | 17.5 | 3537.4 | 3810.3 | 5.828／0 | 265.2 | 1.31 |
| 4 | 60／60／60 | 0 | 11.40 | 20 | 28.3 | 3973.3 | 4252.0 | 5.635／3 | 261.8 | 0.81 |
| 8 | 60／60／60 | 0 | 11.29 | 29 | 56.1 | 4123.2 | 4430.7 | 5.684／3 | 252.4 | 0.81 |
| 12 | 60／37／37 | 23 | 10.93 | 24 | 49.7 | 2767.3 | 3048.4 | 3.650／1 | 255.9 | 0.81 |

四档均无其他 HTTP 错误、执行失败或 OOM，cgroup PID／线程峰值观测均为 25。12 并发的 23 次 429 来自单个 Cloud 代理实例共享的 8 个在途请求上限。每档连预热最多 63 次请求，未达到 300 次／分钟的来源 IP 上限，共享上限在文本的按用户并发门禁之前检查。在 8 并发档，短／长文本端到端 P95 为 82.9／88.0 ms，PNG 排队 P95 为 4619.1 ms、执行 P95 为 313.5 ms。PNG 单子进程队列是这组样本的长尾来源。12 并发档仅 13 个 PNG 获受理，尾延迟缩短对应受理量下降。[Cloud 代理](../../website/cloud-proxy.mjs)

用同一隔离参数重新执行本机恢复演练。关闭官网代理至恢复后按原幂等键取回原任务耗时 419 ms，后续重放只返回同一任务。真实 DSH 会话目录实现经本机归档、SHA-256 比对、恢复和子进程续聊，正向交接 391 ms，将带新增回合的卷回交并续聊 391 ms。源、目标、回退依次验证 1、2、3 个合成回合，观测到零缺失回合和零真实模型调用。测量范围是本机内存控制面和本机临时卷，生产备份、部署与网络均未参与。[容量脚本](./scripts/ga-local-mixed-capacity.mjs) · [本机容量原始回执](../../.tmp/ga-local-mixed-capacity-results.json) · [本机恢复原始回执](../../.tmp/ga-local-rehearsal-results.json)

在具备 systemd 的本机 WSL 管理 shell 切到仓库目录后，逐档复跑：

```bash
run_local() {
  systemd-run --wait --collect --pipe --quiet \
    -p PrivateNetwork=yes -p NoNewPrivileges=yes -p User=1000 \
    -p CPUQuota=175% -p MemoryMax=1536M -p TasksMax=256 -p RuntimeMaxSec=120 \
    -p TemporaryFileSystem=/tmp:rw,size=640M,mode=1777 \
    /usr/bin/env -i PATH=/usr/bin:/bin HOME=/tmp TMPDIR=/tmp \
    /usr/bin/node --disable-warning=ExperimentalWarning "$@"
}
for concurrency in 1 4 8 12; do
  run_local "$PWD/apps/cloud/scripts/ga-local-mixed-capacity.mjs" "$concurrency"
done
run_local "$PWD/.tmp/ga-local-rehearsal.mjs"
```

该 WSL 的官网和两个子进程共享一个 cgroup。现役由独立官网、Worker 与 renderer 服务承载，磁盘、额外 Worker tmpfs、Chromium、FFmpeg、真实 DSH、Supabase 往返和多账号持续流量仍需隔离 staging 验证。暂无可确认与现役对等的 staging。上述本机观测不作为全量流量阈值、生产 RTO／RPO 或告警送达回执。

2026-11-21 复跑本机数据库冷备恢复。PostgreSQL 18.7 的两个临时集群只用回环网络和合成数据。按现役顺序应用 91 个基线迁移、0095、0094。源库干净停机后，复制并校验 1,243 个数据目录文件耗时 1.447 秒。从目标恢复开始到原任务可查询为 1.821 秒。原任务、0095 用量和唯一 0 Bcoin 终态账本凭证均可读。源库在快照后 1.954 秒新受理的合成任务没有出现在目标库。本机冷备未回放 WAL，生产恢复时限和数据丢失上限仍需用目标部署方案单独验证。

##### 2026-11-21 官网 Cloud 网关并发隔离候选

官网进程启动时从服务环境读取配额。两项均未设置时，继续由每个代理实例的 8 个在途槽位统一承载全部 Cloud 路由。启用隔离须同时设置 `BOWERBIRD_CLOUD_MAX_IN_FLIGHT`（2–16）和 `BOWERBIRD_CLOUD_MAX_STORAGE_IN_FLIGHT`（1 至总量减一）。无效配置会在开始监听前拒绝启动。已登记的签名上传和下载同时占用共享槽位及 Storage 子槽位，Storage 达上限时仍为控制、查询及文本代理保留至少总量减 Storage 上限个槽位。既有 300 次／分钟来源 IP、10,000 个 IP 桶、已鉴权账号跨 Agent／聊天 8 个在途文本请求、180 秒超时和 429 `Retry-After: 60` 沿用。完成、异常、超时及客户端断开均归还已占用槽位。账号、支付及更新网关使用各自的入口与配额。[官网 Cloud 代理](../../website/cloud-proxy.mjs)

北京时间 01:22 完成同一隔离环境的 A/B。原 WSL cgroup 和 tmpfs 限制继续生效，另将文件描述符软硬限额都设为 1024。每档按前述比例提交 60 个相同合成控制样本，4 个模拟核验账号分配给提交端。四路各 16 MiB 的合成视频先经实际签名下载路由送首块，持续占槽至全部控制提交收到结果，再完成流式下载。每组的四路下载与 64 MiB 数据均通过长度及 SHA-256 检查。

| 在途控制数 | 基线完结／429 | 候选完结／429 | 候选完结 / 秒 | 候选等待队列峰值 | 候选网关 P95 ms | 候选端到端 P95 ms | 候选内存峰值 MiB | 候选 FD 峰值 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 60／0 | 60／0 | 10.46 | 17 | 18.2 | 4117.3 | 266.7 | 36 |
| 4 | 60／0 | 60／0 | 9.61 | 20 | 35.8 | 4990.1 | 278.4 | 46 |
| 8 | 29／31 | 60／0 | 11.09 | 28 | 45.6 | 4476.1 | 301.4 | 58 |
| 12 | 25／35 | 60／0 | 10.54 | 43 | 45.1 | 4694.8 | 317.7 | 70 |

候选取总量 16、Storage 4，仅用于本机 12 个在途控制加 4 个持续传输的目标。八组均无其他 HTTP 错误、执行失败或 OOM；候选 12 档内存峰值 317.7／1536 MiB，网关及同进程合成客户端合计 FD 观测峰值 70／1024，临时写盘峰值 0.81／640 MiB。受理增加后，12 档的 PNG 排队 P95 为 4970.6 ms。另有 52 项隔离回归通过，包含越界配置、签名上传和下载共享子限额、查询保留槽位、超时和断开释槽、轮换令牌仍按账号限流、同来源第 301 次请求拒绝，以及账号、支付、更新与桌面路由契约。[容量脚本](./scripts/ga-local-mixed-capacity.mjs) · [本机 A/B 原始回执](../../.tmp/ga-local-gateway-concurrency-results.json) · [网关回归](../../website/scripts/cloud-proxy.test.mjs)

复跑沿用上节命令。在 `systemd-run` 增加 `-p LimitNOFILE=1024:1024`，脚本并发参数后追加 `4 4`（模拟账号数、同时签名下载数）。基线使用空白服务环境，候选在 `/usr/bin/env -i` 后、Node 命令前加入 `BOWERBIRD_CLOUD_MAX_IN_FLIGHT=16 BOWERBIRD_CLOUD_MAX_STORAGE_IN_FLIGHT=4`。该样本经内存 Edge 桩，未覆盖最大 JSON、生产网络往返或持续多租户负载。生产设定应根据目标隔离 staging 的实测容量、排队和上游限额确认。

同日另外验证保持 8 个总槽、签名 Storage 子上限为 4 的候选。基线和候选都提交 8 路各 16 MiB 的持续签名下载及 4 个在途、共 60 条控制请求。基线 8 路下载全通过且 60 条控制全部 429。8／4 候选受理 4 路下载并逐流校验 64 MiB，超额 4 路收到 429 和 `Retry-After: 60`，60 条控制全部完成且零其他错误或 OOM。内存峰值 286.7／1536 MiB，进程 FD 峰值 46／1024。复跑参数基线 `4 4 8 0`，候选 `4 4 8 4`，最后一位为预期 Storage 429 数。该组合验证在现有总槽位内保护控制面的行为，目标容量仍待过门槛。

候选阶段的最小发布范围是从现役官网版本复制后仅更换 `cloud-proxy.mjs`，在独立官网服务配置中成对设置已验证值。回退时撤销本批两个配置项即可恢复共享 8 槽行为。需要回退代码时，按既有官网程序原子切回本批前的现役目录，复核健康、固定 Cloud 路由和旧客户端取回原单。

##### 2026-11-21 官网 Cloud 网关 8／4 已上线

经用户批准，部署范围为现役官网复制版中的 `cloud-proxy.mjs` 以及官网服务独立 `80-cloud-capacity.conf`。北京时间 02:36:54 二次读回，官网运行于 `20261121-cloud-capacity-8-4`，进程总在途 8、签名 Storage 在途 4。已复核候选 SHA-256 `ac2ca1d0c79dc4120ca35c858ddf9f20bc86f09c702cc30a35db1857744ffadb`、其余 94 个文件身份或内容、主 systemd 单元和 Nginx 配置。新官网进程无额外重启，读回 25／1024 FD。回环和公网 `/healthz` 204。三个更新通道总计 6 项跳转和清单核对、5 项固定匿名拒绝均与切换前一致。Windows 26.11.2003、Apple Silicon 26.10.801、Intel 26.10.1501。只在隔离环境做过混合压力。此次上线后检查为低流量回执，目标规格容量、实际容灾和外部告警仍待现场验收。

现役回退入口为 `/opt/bowerbird/deploy-backups/cloud-capacity-8-4-20261121/release.py rollback`。回退先核验原部署文件、链接和独立配置身份，然后恢复 `20261120-windows-26.11.2003` 并移除本批 drop-in，只重启官网。拒绝覆盖后续版本。原子切换、故障回退及重复回退已在本机练习。[本机执行回执](../../.tmp/cloud-capacity-8-4-20261121/approved-verify.json)

### 5. 微信扫码登录（H5，备案域名 bowerbird.cn）

登录链路：桌面/官网 → 系统浏览器打开 `open.weixin.qq.com/connect/qrconnect`（appid/回调域由 `wechat-login` GET 按 Secrets 组装）→ 微信回调到备案域名静态中转页 [website/wechat-callback.html](../../website/wechat-callback.html)（VPS 直接伺服该静态文件）→ 按 `state` 前缀分流：`dt_` 跳 `bowerbird://wechat/callback` deep link 由桌面 Rust 校验后 POST 换会话；`web_` 中转页同源校验 sessionStorage 后自行 POST 换会话。`wechat-login` Function 用 service role `generateLink(magiclink)` 取得 `hashed_token` 与 GoTrue 返回的 `verification_type`，再调用 `/auth/v1/verify` 铸真实 GoTrue 会话（unionid→确定性合成邮箱建号，0070 后注册不再赠送 Bcoin）。

```bash
supabase functions deploy wechat-login --no-verify-jwt   # §4 的 secrets（H5 段）备好后执行
```

微信侧与 VPS 侧手工步骤：

1. 微信开放平台 → 网站应用 → 授权回调域填 `bowerbird.cn`（不带协议、不带路径）。
2. `wechat-callback.html` 随官网 `dist/` 一起部署（`WECHAT_REDIRECT_URI=https://bowerbird.cn/wechat-callback.html`）；与官网同源，nginx/官网 server.mjs 无需任何改动。
3. `ALLOWED_ORIGINS` 必须包含 `https://bowerbird.cn`（官网浏览器直调该函数走 CORS）。
4. Supabase Dashboard 无需改动：微信链路不经过 GoTrue redirect/邮件模板，会话由 service role 经 `generateLink`+`verify` 直接签发。

### 5.5 桌面账号官网网关（2026-10-22）

桌面账号传输入口为 `https://bowerbird.cn/api/account`。实现位于 `website/account-proxy.mjs`，由 `website/server.mjs` 挂载；桌面 `CloudConfig.account_api_url` 在官方构建中固定配置，测试配置为空时才使用测试 Supabase 地址。微信 GET/POST、邮件 OTP、PKCE/refresh token 交换、签名权益和兑换走此入口；生成、理解、分类及 Storage 仍使用各自现有 Cloud 路径。本次不改 Edge Function、SQL、计费或密钥。

- 严格开放上述方法和路径；邮箱验证仅 GET `/auth/v1/verify`，token grant 仅 `pkce` / `refresh_token`。上游从服务器公开配置读取，函数区域固定 `ap-northeast-1`，不接受客户端目标地址。官网仍只配置 publishable/anon key，不放 service role；权益和兑换原样转发用户 Bearer，由 Supabase 校验。
- 输入 64 KiB、输出 1 MiB，上游 20 秒超时；不跟随上游重定向、不自动重发授权码或刷新令牌、不转发 cookie。邮件验证只允许桌面 `bowerbird://auth/callback`、官网同源，以及原有开发 Site URL `http://localhost:3000`。返回的 state/code 保持完整，登录客户端继续执行 pending state / PKCE 校验。
- Nginx `/api/account/` 禁止 access/error 请求日志、缓存和 Referer 泄漏，限制上传及等待时间；Node 不记录请求正文、查询参数、用户令牌。网关错误只输出固定文案与错误码，桌面仍使用 `accountErrorMessage`。有效业务 JSON 字节保持，客户端继续使用原公钥验签权益。
- 按 IP 限制账号 120 次/分钟、邮件 5 次/10 分钟，最多 10,000 个内存桶；仅在 loopback 且显式信任代理时使用 Nginx 覆写的 `X-Real-IP`。Supabase 自身限流仍生效；不使用需要 secret key 的 `Sb-Forwarded-For`，故 Auth 上游也可能按 VPS 出口聚合限流。扩容时应单独评估，不能靠放宽鉴权解决。
- Supabase 的 magic link / confirmation 两个模板，仅将原 `ConfirmationURL` 链接改成官网 verify 路径，保留 `TokenHash`，type 分别 `magiclink` / `signup`，`RedirectTo` 经 Go 模板 `urlquery` 编码。原 Site URL、回调白名单保持；已发送的旧邮件仍是旧入口。管理 API 同时将 `mailer_templates_custom_contents` 中对应的自定义模板状态置 true；应核对内容和此派生状态，而不是忽略所有额外字段变化。

首轮网关发布目录 `/opt/bowerbird/website-releases/20261022-account-gateway`，此前目录 `20261022-windows-26.10.2202` 保留。`account-proxy.mjs` SHA-256 `1e0bcd8680bcc19d5d45e6efe7de02af248503772228496e01e078641e1cf49a`。服务器 `/tmp/bowerbird-account-gateway-20261022/` 保存部署/回滚脚本及 Nginx 原配置；本机 `.tmp/account-gateway-20261022/` 保存原邮箱模板、只读回查与链路报告。回滚模板须先逐字核对现值仍为本次内容，再只恢复这两个模板；最后回滚网关，避免已发新邮件失效。后续桌面发布会继承网关，不能只回退目录而遗忘仍在使用新路径的客户端。

验证：Node 网关 10 项和官网更新入口回归、Rust Cloud 44 项、TypeScript；候选/现役/公网二维码 HTTP 200、无效刷新 400、匿名权益 401、邮件验证 303；实际 Rust CloudClient 四项网关对照通过。独立临时账号经真实邮件验证（admin generateLink，不发邮件）、刷新和权益查询通过，Ed25519 验签成功，无效兑换被拒绝，账号已删除。真实 PKCE 邮件投递及另一台电脑的微信扫码完整回跳尚待实机确认，不能用这些测试声称原机已登录成功。

部署时曾因完整复制下载目录耗尽磁盘；已对本轮目录与上一版相同的 38 个不可变包逐字节核对，再原子共享硬链接，释放 1,149,724,089 bytes，所有下载路径保留。后续发布只对不可变安装包共享链接，配置、首页、更新 JSON 必须独立复制，避免修改现役或回滚清单。

### 5.6 ComfyUI TOS 安装授权（2026-10-23）

新增 `comfy-download` v1：平台 `verify_jwt=true`，函数再通过 `requireUser` 验证身份，实时读取订阅并允许有效 Pro／Studio 或 `app_metadata.bowerbird_test=true`。仅为 `_shared/comfy-download-manifest.json` 的六个固定资源签发 1 小时 GET URL，不接收自定义桶/主机/路径、不扣积分、不转发大文件。签名与原生清单交叉检查及官方 SDK 向量验证见 [本机 H3](../../dev-doc/COMFYUI-LOCAL-VIDEO.md#tos-安装下载接入2026-10-23服务已上线客户端待发布)。

Secrets 仅新增 `COMFY_TOS_ACCESS_KEY_ID`、`COMFY_TOS_SECRET_ACCESS_KEY`，从用户填写的根 `.env.tos` 安全导入，临时 env 文件已删除；不放进网页或桌面。Supabase Secrets 更新使既有 15 个函数版本号各加 1，原代码包 SHA/JWT 配置逐一相同，无其他函数源码、数据库迁移、价格或 Worker 部署。

官网 `/api/account/functions/v1/comfy-download` 仅 POST，经现有无日志、no-store、限流网关；10:16:15（北京时间）现役 `/opt/bowerbird/website-releases/20261023-comfy-tos`，前版 `/opt/bowerbird/website-releases/20261023-tos-distribution` 保留。唯一文件差异 `account-proxy.mjs`，SHA-256 `363bdde73b028bcaf90cb31dfb0af756abeab7955c61cf0b87f3eb2bd875a53e`；回滚时原子恢复前版 symlink 并重启 `bowerbird-website.service`，必要时另移除本次新函数及其专用 Secrets。不要还原其他函数或改桶 ACL。

代码、候选/现役/公网拒绝未授权、三平台更新保持、账号网关及 6 个对象真实签名 Range/匿名/过期拒绝已验证。自动审批阻止了临时生产账号写入验收，因此没有声称线上真实 Pro 登录至下载的完整链路通过；全新安装/GPU 和新客户端发布仍待完成。证据本机 `.tmp/tos-migration/comfy-*` 及 VPS `/tmp/bowerbird-comfy-tos/`。当前公开桌面包仍使用旧安装器，须发布包含新原生代码的版本。

### 5.7 生成与签名文件官网网关（2026-10-28，已部署，客户端待发布）

**后续客户端发布：** 2026-10-28 15:29:20（北京时间）Windows **26.10.2801** 已签名发布，源码 be4a3f11；generate-proxy、参考视频上传、图片／视频与分层包下载已包含官网网关路由。官网现役 `/opt/bowerbird/website-releases/20261028-windows-26.10.2801`，回滚 `/opt/bowerbird/website-releases/20261028-cloud-gateway`，Nginx 与生成／账号代理保留；无 Edge／Worker／价格／支付变更。原故障电脑完整生成和实际账单尚待用户更新后验收。包与发布证据见 [桌面自动更新](../../dev-doc/DESKTOP-UPDATES.md)。

`website/cloud-proxy.mjs` 由 `server.mjs` 挂载到 `/api/cloud/`；独立于账号入口，不放宽账号的 64 KiB 限制。桌面 `CloudConfig.endpoint("generate-proxy")` 使用现有官方账号配置的同源 `/api/cloud/functions/v1/generate-proxy`，其他函数保持原路由。`generation_transfer_url` 只接受原配置 Supabase 同源、HTTPS、私有生成桶的签名地址，再改为官网入口，保留原 token 查询字符串；账号网关配置为空的隔离测试仍使用测试上游。

- POST 只开放 `generate-proxy`，要求用户 Bearer、JSON 对象，最多 20 MiB；固定区域 `ap-northeast-1`，正文和正常业务 JSON 原样转发，响应 JSON 最多 1 MiB。Supabase 继续校验用户、任务归属、价格和预授权。共用该函数的图层任务也走此入口，其 JSON 文件走下述签名下载。
- PUT 只开放 `storage/v1/object/upload/sign/generation-temp/jobs/<UUID>/inputs/video-<index>.mp4|mov?token=...`，要求 MP4／QuickTime MIME 和精确 Content-Length，最多 200 MiB；GET 只开放相同桶下 `jobs/<UUID>/outputs/result.png|jpg|webp|mp4|json` 的签名路径。没有通用代理目标、任意对象或管理入口。
- 文件流式转发，不缓存在内存或磁盘；下载传输上限 500 MiB，桌面原有图片 20 MiB／视频 500 MiB／图层包 256 MiB 和大小／SHA-256 校验保持。签名由原 Storage 颁发，网关不签发凭据，不向 Storage 额外转发用户 Bearer／Cookie／API key。
- 上游仅取既有 `SUPABASE_URL` 和 publishable/anon key，不需要 service role。拒绝跳转，不自动重发任何请求；中断或超时保留原任务查询语义，不改变幂等键、上传完成确认或计费。请求总上限 180 秒，客户端断开即中止上游；每 IP 300 次/分钟、最多 10,000 个内存桶、全局最多 8 个在途请求。仅 loopback 加显式 `BOWERBIRD_TRUST_PROXY=1` 才接受被 Nginx 覆写的 X-Real-IP。

部署顺序：

1. 基于现役官网创建独立候选目录，复制 `server.mjs` 与 **`cloud-proxy.mjs`**，保留现役账号模块、配置、静态文件、安装包和更新清单；不要用旧本地整站覆盖现役。仅不可变下载包可共享硬链接。
2. 将 `website/deploy/cloud-gateway.nginx.conf` 合入官网 TLS server，保持 `/api/account/` 原配置。新入口 200 MiB 上限、关闭请求／响应缓存与缓冲、关闭重试及请求日志；Node 上游仍为 `127.0.0.1:4173`。候选及 `nginx -t` 通过后才原子切换并重启／重载。
3. 验证公网未登录生成 401、非法路径拒绝、健康检查及旧账号／三平台更新入口。使用独立测试会话验证原任务查询、签名上传下载；真实付费模型验收单独记录，不能用匿名 401 声称生成成功。
4. 网关在线验收后才发布包含新路由的桌面版本。旧桌面仍走旧生成路径；仅部署官网不能修复已安装旧包。客户端发布前可以完整回退官网候选；发布后必须保留新入口，除非同步回退所有受影响客户端，不回退数据库／账本／Worker。

验证：`node --test --test-timeout=10000 website/scripts/cloud-proxy.test.mjs website/scripts/account-proxy.test.mjs website/scripts/app-updater.test.mjs` 共 27 项通过；Rust `cloud::` 46 项、`commands::layers` 4 项通过。覆盖模拟 10054／超时不重发、原任务身份／业务错误保持、恶意目标与跳转拒绝、请求限额、真实 Node fetch 回环上传／下载、上游未完成即收到文件字节、客户端断开取消、并发上限、慢请求及账号／更新兼容。没有调用真实模型，也没有在故障电脑验证；官网网关及 Nginx 配置已上线，现役 Windows 包仍为 26.10.2401，客户端尚待发版。视频服务和价格继续保持既有关闭状态，不随此网关发布自动开启。


**2026-10-28 部署证据：** 北京时间 14:58 完成，现役官网为 `/opt/bowerbird/website-releases/20261028-cloud-gateway`，上一版 `20261025-admin-nickname` 保留。从现役复制，84 个原文件逐项保持，只有 `server.mjs` 改动并新增 `cloud-proxy.mjs`；不可变安装包共享硬链接，配置、首页、后台和更新清单保持独立原副本。现役环境保持 root 600，候选使用 sudo 启动，未放宽权限。Node 18.19.1 下 27 项回归通过；Nginx 配置检查、候选 4174／现役 4173／公网健康、二维码、匿名及无效用户生成鉴权、无效上传／下载签名拒绝、非法路由和三平台更新回归通过，页面／后台／清单哈希与部署前一致。临时候选已退出，官网服务 active。只读／拒绝请求没有创建生成任务或扣费；不能以此代替已登录原机生成验收。

`server.mjs` SHA-256：`97db617660fd78df2066757e7b1d80272ec995a193958b56a1388850adf77f21`；`cloud-proxy.mjs`：`375895f636e317659bc4ddfd0ae6d945341423a86e1d1abe740ec1a158623e0e`；原 `account-proxy.mjs` 仍为 `363bdde73b028bcaf90cb31dfb0af756abeab7955c61cf0b87f3eb2bd875a53e`。本机证据 `.tmp/cloud-gateway-20261028/`，服务器 `/tmp/bowerbird-cloud-gateway-20261028/` 保存候选／现役／公网报告、原 Nginx 配置与 `rollback.sh`。该脚本仅允许当前为本轮或原基线，恢复原目录和 Nginx 并重启／重载；客户端发布后不得直接撤销新入口。没有部署 Edge、Worker 或数据库迁移，没有修改视频开关／定价、账号配置、安装包或更新清单。发版对话接手时必须基于本轮现役目录，保留新的 `cloud-proxy.mjs` 与 Nginx 入口，不能用旧整站覆盖。

### 2026-10-28 视频未开放误报媒体类型（已修正）

用户在更新最新正式版后确认 Cloud 图片正常，提供的视频失败记录为 `service 与生成媒体类型不匹配`。请求为 video、`video_seedance25_480p`、480p，组合正确；当日只读核查三个 Seedance 2.5 服务和对应价格均 active=false。现役 v41 `serviceFor` 对服务未开放、查询失败均复用了媒体类型错误，导致错误归因。

北京时间 16:03 定向部署 `generate-proxy` **v41→v42**，`verify_jwt=false` 保持，函数内仍按原方式验证真实用户：正常形状但无 active 服务返回 `not_configured` 和明确中文，查询异常返回 `internal_error`，实际媒体／分辨率不一致仍返回原参数错误。分层原有未开放提示保留。部署前已先用旧代码复现 3 项失败、修复后 5 项通过；从现役依赖建立候选再次通过全部 5 项，类型检查通过，没有真实模型调用。

下载回核归一化入口 SHA-256 `9770710d299c6ba2bfe0e08511e95a912221fc59e471324b4b5427e496adb96e`；其他函数版本／JWT、图片／视频服务及视频价格逐项与只读基线一致。第一次发布在 Supabase 构建服务拉取 JSR 时超时，现役保持 v41；重试同一候选成功。不需要桌面重打包即可收到新服务端错误，但这项修复没有开启视频服务。

证据与原 v41 源码位于本机 `.tmp/cloud-generation-20261028/`：`read-only-report.json`、`live/`、`candidate/`、`verified/`、`message-deployed.json`。若回退，仅从已保存的 v41 `live/` 部署 generate-proxy 并保留原 JWT，不动其他函数或账本。Edge 下载包不含仅用于类型检查的 `ark.ts`；候选补回本地该类型依赖，入口只使用 `import type`，不新增 Ark 运行时。

上述 16:03 发布只修正错误提示；其后用户明确确认「启用三个档位并做真实验收」，执行结果如下。

### 2026-10-28 Seedance 2.5 三档启用与真实验收

北京时间 18:09 原子启用 `video_seedance25_480p/720p/1080p`：仅修改 `service_costs` 和 `video_service_pricing` 六个 active 标志，前后完整快照确认其他服务、参数、价格及 20261023 版本保持。动态价格服务的 `unit_cost=0` 保持，不能把该列误当免费或直接写成示例秒价。5 秒、16:9、无参考视频报价分别为 **110／245／600 Bcoin**。无需再发桌面包，Windows 26.10.2801 已有官网生成网关。

18:12–18:15 使用独立正常权限临时账号经官网 `/api/cloud` 完成一次真实 480p 文生视频：5 秒、16:9、无音频／参考图／参考视频。Cloud job `dfe69215-7da9-4308-8bc0-9a9d91ca4264`，上游 `cgt-20261028181253-87tfi`，固定模型 `doubao-seedance-2-5-260628`。仅一条上游创建；后续队列租约重领只查询原任务，数据库 `attempt_count=9` 不代表九次付费提交。验收脚本前置曾错误期望图片权益目录包含视频，并使用不支持的 `action=create`；均在上游提交前停止，后者确认无任务／hold 后复用原账号及原幂等键纠正，没有额外真实生成。

真实返回 MP4/H.264，854×480、24fps、5.041667 秒、796831 字节，无音轨。官网签名下载完整字节及 SHA-256 `ceaf9e38a9237cb950036b8f4d43a6684c3171fa2052e919b83f77e729eb2929` 与服务端一致，接收确认已持久化；原 key 查询返回同一任务。数据库恰好一 job、一 hold、一 confirm，预留／最终扣费均 **110 Bcoin**，hold=confirmed。测试专用合成 110 Bcoin 已全部消费，未创建支付订单、未动真实用户余额；Auth 临时身份已删除、账务审计保留。上游实际返回 48437 completion_tokens，按配置刊例率内部折算 ¥3.39059，此数不是供应商发票核验。新 hold 使用提交时固定报价，实际 token 略高于预估不会追加扣费。

15 项 Worker 视频提交／恢复／产物／用量回归通过。证据：`.tmp/cloud-generation-20261028/activation.json`、`real-video.json`、`audit.json`、`acceptance.json`；本地视频 `seedance25-480p-5s.mp4`。仅 480p 文生视频真实验收；720p／1080p 已启用并核对报价，未额外付费测试，参考图／视频模式、故障电脑实际入库及重启恢复仍待各自实机验收。9 月 6 日旧 unknown 案例未重发、未认领或退款。本次未重建 Worker、修改模型、发布安装包或变更其他服务。

需要停止新视频任务时，在同一数据库事务将上述三个 service 的两张表 active 恢复 false；保留原任务、账本和 Worker，允许已提交任务继续查询／下载／结算，不能以回退开关为由重投或退款。完整前态保存在 activation.json。

## 6. 验证

```bash
# 1. RLS/积分测试（需要本地 Node + Supabase CLI）
cd apps/cloud
supabase db reset
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/billing.sql
node scripts/test-billing.mjs
node scripts/test-payment.mjs
node --env-file=.env scripts/test-payment-webhook-smoke.mjs  # 本地有回调密钥时同时验证正确签名分支

# 2. Edge Functions 冒烟（需要本地 Deno + Supabase CLI）
supabase functions serve --env-file .env
# 另一个终端：
curl -H "Authorization: Bearer <测试用户 access token>" \
  "$SUPABASE_URL/functions/v1/entitlement?forceFunctionRegion=ap-northeast-1"

# 3. 真实注册 → 预授权 → 方舟出图 → 确认扣分 → 清理临时账号
# 会产生一次真实方舟费用；脚本从 .env 读取凭据，不输出 key。
$env:CLOUD_E2E_FUNCTION_REGION='ap-northeast-1'
node --env-file=.env scripts/test-cloud-e2e.mjs
Remove-Item Env:CLOUD_E2E_FUNCTION_REGION

# 4. VPS 异步链路（生图/理解，需 VPS Worker 已上线；UNDERSTAND_ASYNC 翻 true 后）
node scripts/test-generation-e2e.mjs basic     # 多参考图真实出图 + 失败回滚
node scripts/test-understand-e2e.mjs basic     # 真实 Vision 反推 + 失败回滚与免费额度回补
node scripts/test-understand-e2e.mjs guard     # 幂等重放 + 越权 404
node scripts/test-understand-e2e.mjs crash-create   # 配合 VPS 上 kill -9 Worker：输出 CRASH_JOB_ID
node scripts/test-understand-e2e.mjs crash-check <CRASH_JOB_ID>  # Worker 重启后验证 outcome_unknown 冻结

# 5. Agent 控制面（不调用模型、Vision 或生图；并发脚本只在 claimable Agent 队列为空时运行）
node --env-file=.env scripts/test-agent-clarification.mjs
node --env-file=.env scripts/test-agent-concurrent-claim.mjs
node --env-file=.env scripts/check-agent-runtime-health.mjs
```

## 7. 桌面端/官网真机验收

- 桌面端：构建前通过构建环境或 gitignored `apps/cloud/.env(.local)` 提供 `SUPABASE_URL` + publishable key；官方构建会将二者内置，用户设置不能修改。启动 app → 确认设置中 Bowerbird Cloud 显示“官方服务已配置” → 邮箱 Magic Link 登录 → 创作板选「Bowerbird Cloud」出图 → 查看积分扣减与流水。正式调用默认路由到东京 `ap-northeast-1`。
- 官网：把 `SUPABASE_URL` 与 `SUPABASE_PUBLISHABLE_KEY` 填到 `website/.env.local` 与 Render 环境变量，重启后登录验证共享积分。

## 支付（Mock）

`create-checkout` / `payment-webhook` 现役仍只提供 **Mock 契约**（验签、幂等、状态机）。2026-10-25 用户确认商户资质已完成，后续按微信支付直连实施，不再等待 superun。当前开关不是启用真实支付的实现；须先完成 [P7 技术接入与验收](../../dev-doc/ARCH-ADJUST-PLAN.md#p7--订阅与支付) 再开放购买。现有 `SUPERUN_WEBHOOK_SECRET` 只供旧 Mock 使用，不作为微信支付凭据，也不在本次研究中删除。

## 注意事项

- Supabase secret/service-role 与支付 secrets 只在 Edge Functions；方舟生图 Key 还会存在于受限 VPS Worker。桌面端只持构建期内置的 URL/publishable key，用户不能编辑。
- `DAILY_COST_LIMIT_CNY` 是上海自然日的全站预估成本上限；单次预估成本 = 预扣积分 × `COST_CNY_PER_CREDIT`（默认 ¥0.047）。`RATE_LIMIT_PER_USER_PER_MIN` 是同账号每分钟首次上游请求数；同一幂等键重放不重复占用额度，也不会重复提交上游。
- `BOWERBIRD_CLOUD_MOCK` 与 `BOWERBIRD_PAYMENT_MOCK` 是两个独立开关：前者控制算力，后者控制支付。
- 部署完成后请告诉我「已部署」，我会继续真机验收（登录 → 积分 → 生成 → 流水 → 扣费/回滚）。

## 2026-11-06 Cloud 全通路与 Agent 原单恢复

官网版本 `20261106-cloud-routing` 已由候选、现役、公网各 14 项检查验证；前版 `20261106-h3-agent-gateway` 保留回滚，仅代理及新契约变化，86 个其他文件保持。`agent-run` v53→v54 以下载的现役源码为底，只增加 `get_by_key` 只读恢复，保留 `verify_jwt=false`、内部用户鉴权、原计费与 FeaturePolicy；部署后源码读回一致，其他函数版本不变。没有迁移、Worker 或密钥变更，没有创建真实付费任务。Windows 26.11.602 已签名发布，2026-11-06 19:25:05（北京时间）公网复核通过，现役官网 `20261106-windows-26.11.602` 保留全部新增网关；回滚目标 `20261106-cloud-routing`。完整契约、拒绝与恢复边界、验证及回滚见 [CLOUD-TRANSPORT](../../dev-doc/CLOUD-TRANSPORT.md)，原始证据 `.tmp/cloud-routing-20261106/`。
# 2026-11-18：个人即梦建卡选项修复

北京时间 11:50，生产 `generation-worker` 以现役镜像 `39faba7d53a5` 为基线，仅更新 `/cloud/supabase/functions/_shared/chat-card-tool.json` 的 `provider` 字段，取消个人 Flash／Lite 新选项。候选在禁网容器中通过 DSH profile 工具测试，切换后核验镜像 `a4c3ff552b87`、文件 SHA-256 `c719751af7d803e2aa06ee09bd1aa5ee0a5616295169cdd23e7045ff3504057d`、运行状态、重启数 0 与 Compose 配置一致性。未部署 Edge、数据库或修改 Cloud 生图服务。

现场证据在 VPS `/tmp/dream-route-cloud-20261118/cloud-active.json`，持久备份在 `/opt/bowerbird/deploy-backups/dream-route-cloud-20261118/`。如需回滚本次发布，先确认现役仍为上述镜像，再运行 `sudo python3 /tmp/dream-route-cloud-20261118/cloud.py rollback` 恢复原镜像与宿主文件。

# 角色声音提示词优化生产部署

## 04:52 原会话续聊修复上线与验收

2026-12-01 北京时间 04:52:37，经用户确认，生产 VPS 重建并启动 `generation-worker`。切换前五类活动队列均为空。线上读回镜像为 `sha256:dfe6581dd7afdad8613549658f73c15ad88dc764597f0993fbcda942e3f1f527`，处理器 SHA-256 为 `4a59821ff59ff5bd31d766af3f51d45906e2f897a3227d76ab770912e84669e6`。Skill 注册代码和正文哈希与首版一致，`/app/text-skills` 只读，`/dsh-sessions` 可写。容器处于运行状态，重启计数为 0，OOM 为 false。

Chromium 声音卡验收使用生产云端接口、一次性测试账号和隔离的本机卡片存储。新台词为「七号灯塔旁边的小船已经靠岸了。请提醒大家带上雨伞，慢慢走过来。」

| 步骤 | 线上与卡片回执 |
|---|---|
| 首轮优化 | Agent Run `1ab81fce-236a-442a-b3ed-004512ec412b` 成功，卡片历史读到 `dshContinuation: true`。返回 `(gentle and clear, unhurried pace, warm reminder, calm ending)七號燈塔旁邊嗰隻艇仔已經埋岸喇。提提大家帶埋把遮，慢慢行過嚟啦。` |
| 同一会话续聊 | 在原会话 `o-1ab81fce-236a-442a-b3ed-004512ec412b` 要求改成安抚语气并以「慢慢嚟啦。」收尾。续聊任务 `2ee32272-4690-45b5-aa3f-2f5c44673797` 成功，保留七号灯塔、船已靠岸和带伞提醒。|
| 卡片回填 | 应用后从工作流节点读回 `voicePrompt.edited`，与续聊回复逐字一致，保留首轮结果。回填文本为 `(gentle and reassuring tone, soft unhurried pace, warm and soothing delivery, calm finish)七號燈塔旁邊嗰隻艇仔已經埋岸喇，大家記得帶埋把遮，慢慢行過嚟，唔使急，慢慢嚟啦。`。本次未触发语音合成，测试账号已清理。|

本次回退目标为 `76ec05f7caa3`。需回退时先核对活动队列和现役镜像，再运行 VPS 上的 `/opt/bowerbird/deploy-backups/voxcpm-continuation-20261201/continue-release.sh restore`。

## 00:15 首版部署

2026-12-01 北京时间 00:15:06，按确认范围切换生产 `generation-worker`。从现役 `sha256:c2943f7b59e5fc64a84fa12e46277124e4051b27a376f9e2f8500058330099d6` 叠加 `cloud-text-skills.ts`，将 `voxcpm-voice-prompt/SKILL.md` 安装到现有只读 Skill 目录。候选在断网、非 root、只读容器通过 11 项文本 Skill 测试。切换前五类活动队列均为空。

| 线上读回 | SHA-256 |
|---|---|
| 首版 Worker 镜像 | `76ec05f7caa3a3766a821ca9c9fd2e1885fcac0abe7a2216ab289f174a9817b6` |
| `cloud-text-skills.ts` | `6962266002eda61c55ff0c00cc2a0eaf973d3d2207919fa0e16dee311ddc508e` |
| `voxcpm-voice-prompt/SKILL.md` | `e8755e5492e8f53e1f0451621ff7354a914351337580a4386dc0cc1e3d5cf804` |

第一次切换因 Docker 返回挂载列表顺序变化触发校验回退。按挂载目标排序重新核对后，切换同一候选。环境、资源限额、会话卷和挂载权限的规范化摘要一致。容器运行，重启为 0，OOM 为 false，Agent、生图、理解和视觉消费者均有启动回执。回退标签为 `bowerbird/generation-worker:rollback-voxcpm-20261201`。回退前核对在途队列和现役镜像，再调用 `/opt/bowerbird/deploy-backups/voxcpm-voice-20261201/release.sh restore`。该脚本拒绝覆盖后续部署的不同镜像。

## 首版线上验收与修复准备

00:16:22，一次性测试账号通过角色声音卡的 Chromium 验收夹具提交了合成台词。浏览器调用生产 Agent Run 接口，流程使用隔离工作区。`cafec4fb-2918-4d43-8c9d-82e1e4ae643e` 于 00:16:41 成功，返回 `(brisk pacing, mildly impatient, with a firm ending)呢份方案點解仲未改好呀？客戶下晝就要睇喇，唔該快手啲啦。`。以原任务身份取回时确认 `text.result` 缺少 `dshContinuation`，因此无法在卡片打开原会话。此次仅执行了一次模型优化，一次性账号已清理。

根因是 `unified-planning-run-processor.ts` 仅对 H3 创建原生会话并验证其恢复键。追加修复复用原会话键和存储协议，让 `voxcpm-voice-prompt` 也经过保存、回执和恢复校验。使用线上固定版本 Skill 作为隔离测试素材，H3 与声音优化均通过中断结算后的原单恢复用例。Worker 类型检查通过。生产切换仅需在现役 Worker 镜像叠加这一份处理器源码，待获准后切换，再用新的合成任务验证首轮、原会话续聊和实际回填。

追加候选 `dfe6581dd7af` 基于 `76ec05f7caa3` 在 VPS 构建。候选断网运行 H3 与声音两项原生会话恢复测试，均通过。自动审批将当时审查报告中的部署表述判定为待确认建议，暂停切换。用户随后明确批准重启及候选镜像，切换和验收结果见本页顶部。

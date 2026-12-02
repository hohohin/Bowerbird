# Colab Phase 0 审查包

包含 {{COUNT}} 个来源、{{UNIQUE}} 份独立内容和 {{ALIASES}} 个同字节副本映射。这里记录的是 QA 探针、试验结果和待验候选。Bowerbird 桌面卡片接入及 H3 上云未在此实现。

## 用 MCP 查看

- 从 `dev-doc/colab-phase0-review/manifest.json` 按 `origin`、`sourcePath` 查找 `publicPath`。`worktree` 指隔离 Phase 0 工作树，`main` 指主工作区。`SOURCES.md` 提供同一组映射的阅读入口。
- `stable` 是签核基线，`candidate` 是未覆盖原树的新候选。`history`、`qa-source` 和 `local-source` 保留各阶段一方文件。与已有文件字节完全相同的来源引用同一个 MCP 路径。
- A100 历史查询的实跑脚本与 GPU 串行补测使用的原因筛选修订版分别保存。生成器校验两个版本的原件摘要，`manifest.json` 关联各自实际回执。
- `evidence` 的历史基线收录 11 份现场记录、5 份计量、2 份官方 UI 回执和 3 份本机回执。[本轮 P0／P1／P2 验收](ACCEPTANCE.md)单列补充回执和待整理工况。原 NDJSON 转成合法 JSON 数组，每条原始记录仍独占一行。`.previous`、依赖、缓存、模型与凭据配置不入包。

## 实测结论

| 试验 | 已确认 | 待确认 |
| --- | --- | --- |
| REST、Jupyter 和 SSH 通道 | 控制面和 Jupyter 成功。通道 A 的 HTTP 代理回 404。通道 B 经主机公钥校验跑通合成 HTTP、WebSocket 和回收。 | 通道 A 仍未通过。 |
| 云端真实 ComfyUI | 0.45.0 无权重工作流在 Colab CPU 上通过对象列表、单次上传及读回、单次提交、WebSocket 事件和 history/view。PNG 内容和尺寸通过，CPU 已释放。 | H3 模型、实际 GPU 性能和商业或地域资格。 |
| OAuth、代理凭据和在途任务 | P2 证实两种令牌实际到期，原任务以同一任务 ID 跨代理到期完成并验证摘要，CPU 已回收。此前一轮只读到 14 个单元的记录另行保存。 | 实际 H3 作业的跨期恢复。 |
| GPU | P0 实得 NVIDIA L4，显存和回收已核对。P2 首次 Standard L4 以 LRO gRPC 9 终止，未分配。第三次 A100 和 L4 独立补测分别返回可归属的 `NO_RUNTIMES`，均经两次原 ID GET 404 和官方面板确认未分配。 | A100 实际硬件、GPU 地域、供给与可用性稳定程度。 |
| 本机真实 ComfyUI | 第一次到 history 200，缺最终图验收。第二次 `view` 返回 200，PNG 357 字节、磁盘内容一致、像素校验通过。第三份本机回执验证了 131 字节上传读回及 357 字节输出，记录进程退出和端口关闭。 | 本机结果不能替代云端 GPU 或 H3 验收。 |

现场只有依赖阶段、操作员中断或回调超时的记录仅证明对应阶段。单次 `before` 计量不表明创建、计费或释放。第一轮长测的 API 回收未确认，另有官方 UI 的 0 个会话回执。GPU LRO 的 gRPC 9 不能用来推断容量或地区限制。

## 脱敏与复验

`publishedSha256` 对应经审查及 MCP 脱敏后的文本。普遍保留的 `sourceSha256` 对应原始字节。对重写了私密字段的回执，`sourceSha256Omitted` 标记原件摘要留本机，叙述中的相应原件摘要也省略。公开副本移除本机绝对路径、账户标识或凭据候选，测试项目与控制台查询使用示例项目。真实账户的绝对 CU 余额已从回执及叙述隐藏，保留原有消耗差额、费率及会话数。`consumed_since_before_cu` 是同回执 `before` 与后续有效读数的差值。现场任务的 `prompt_id` 使用相关记录一致的别名，本机动态端口已隐藏。已退役的探针运行 UUID 和时间仍用于回执关联。

`privacyReplacements` 和 `readerRedactedLines` 记录改写范围。Python 的敏感命名测试以及依赖清单以 Markdown 代码块保存，文件中的协议、事件与原始摘要字段按审查需要保留。审查副本用于阅读，运行测试应使用原始隔离树及对应签核版本。

在有原始材料的本机，以下命令可生成另一份相同内容。输出路径须尚未存在。构建时会走现有 `allowedFile`、`redact`、`list_files` 和 `read_file` 对每个路径逐页回读，不启动 MCP 服务或触碰 Git 索引。

```powershell
node "$Review/tooling/build-review.mjs" $MainCheckout $Phase0Worktree $NewOutput
```

更新原件后先用上面的命令生成新目录，并核对 `manifest.json` 的来源数量、摘要、脱敏类别和新增路径。本轮新增 P0／P1／P2 回执在 `tooling/acceptance-round.json` 中登记，确认文件名、工况和预期结论后移出 `pending`。计量文件和现场回执须用同一 UUID，缺少终态的 NDJSON 无法通过打包验证。历史回执仍在 `tooling/build-review.mjs` 的 `live`、`usage` 或 `extraReceipts` 清单中登记。新增一方文件须登记在 `stable` 或 `sources`。包生成器只读取这些已列路径。

保留 `manifest.json` 中 A100 实跑版对应的本机 `provenance` 字节副本。该副本来自实跑版本仍在时生成的历史审查稿，可用记录的 SHA-256 逐字节核对。后续修改同名 QA 源码时，按实际回执另列版本并登记摘要。

审查者将新副本同步至 Phase 0 工作树的 `dev-doc/colab-phase0-review/`。该树的 `dev-doc/*` 受忽略规则影响，把审查通过的新增文件相对路径逐项放入 `$ReviewedNewPaths`，执行下列命令登记 intent-to-add。之后在现有代码 MCP 分支控制台选择 Phase 0 工作树并导出快照。验收时先通过 `project_overview` 核对分支和导出时间，再用 `list_files` 检查审查包覆盖，并按 `manifest.json` 中的 `publicPath` 读取证据。 [现有代码 MCP 操作手册](../../apps/code-reader-mcp/README.md#本机-mcp-管理工具)

```powershell
git -C $Phase0Worktree add -f -N -- @ReviewedNewPaths
```

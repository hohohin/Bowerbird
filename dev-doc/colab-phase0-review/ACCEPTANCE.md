# Colab Phase 0 本轮验收

实机操作与官方面板采样由本轮授权的测试操作员完成。QA 工程按原回执逐项验证事实、生成脱敏副本并保留审查路径。

| 工况 | 回执结论 | MCP 路径 |
| --- | --- | --- |
| P0/a100 | 明确未取得分配。两次原 ID GET 404，官方 after 空闲且用量记录通过。 | `dev-doc/colab-phase0-review/evidence/acceptance/P0/live-b8070f867337428a8d7fb85e10e8203c.ndjson.json` |
| P0/a100-metering | 官方 before 与 after 读数齐全，after 为空闲，按差额记录。 | `dev-doc/colab-phase0-review/evidence/acceptance/P0/usage-b8070f867337428a8d7fb85e10e8203c.json` |
| P0/a100-history | 认证与 Operations 列表均返回 HTTP 200，已翻至末页。两个目标样本都未匹配到可归属的操作，历史记录未提供原因。 | `dev-doc/colab-phase0-review/evidence/acceptance/P0/a100-history.ndjson.json` |
| P0/a100-third | 该次已归属创建 LRO 为 gRPC 9，ErrorInfo.reason 为 NO_RUNTIMES。两次原 ID GET 404 及官方空闲采样确认未分配。 | `dev-doc/colab-phase0-review/evidence/acceptance/P0/live-3d70af5617034d7baca15e404728be58.ndjson.json` |
| P0/a100-third-metering | 官方 before 与 after 读数齐全，after 为空闲，按差额记录。 | `dev-doc/colab-phase0-review/evidence/acceptance/P0/usage-3d70af5617034d7baca15e404728be58.json` |
| P0/l4 | 目标卡真实硬件盘点通过，官方 after 空闲且原 ID GET 404，确认回收。 | `dev-doc/colab-phase0-review/evidence/acceptance/P0/live-ac39939fa35d4f2c8c7fd79eb9d4c5ab.ndjson.json` |
| P0/l4-metering | 官方 before 与 after 读数齐全，after 为空闲，按差额记录。 | `dev-doc/colab-phase0-review/evidence/acceptance/P0/usage-ac39939fa35d4f2c8c7fd79eb9d4c5ab.json` |
| P1/free | 普通 Free 账号有、无配额头各三项只读 API 均返回 200。两组 Subscription 都确认 Free。 | `dev-doc/colab-phase0-review/evidence/acceptance/P1/external-31b8568228b349a08c62955a263963e3.ndjson.json` |
| P1/paid-control | 首次误选付费账号。六项只读 API 返回 200，Subscription 判定非 Free。仅用于对照。 | `dev-doc/colab-phase0-review/evidence/acceptance/P1/external-06255f9e480645c59d0b3008d5cbd10b.ndjson.json` |
| P2/cpu | 独立验证了 OAuth 和代理凭据的实际到期。任务只提交一次，在代理到期两侧均完成实际运算，重连后取得同一任务并重算摘要。原 ID GET 404 确认回收。 | `dev-doc/colab-phase0-review/evidence/acceptance/P2/live-e3b52fd42e974a3a91434a94c3b0fcda.ndjson.json` |
| P2/cpu-metering | 官方 before、active、mid、after 四段计量齐全。活跃和中途各 1 个会话，清理后为 0 个会话及 0 CU/h。 | `dev-doc/colab-phase0-review/evidence/acceptance/P2/usage-e3b52fd42e974a3a91434a94c3b0fcda.json` |
| P2/l4 | 明确未取得分配。两次原 ID GET 404，官方 after 空闲且用量记录通过。 | `dev-doc/colab-phase0-review/evidence/acceptance/P2/live-96b585275455429eba018e09adcd35b5.ndjson.json` |
| P2/l4-metering | 官方 before 与 after 读数齐全，after 为空闲，按差额记录。 | `dev-doc/colab-phase0-review/evidence/acceptance/P2/usage-96b585275455429eba018e09adcd35b5.json` |
| P2/l4-recovery | 该次已归属创建 LRO 为 gRPC 9，ErrorInfo.reason 为 NO_RUNTIMES。两次原 ID GET 404 及官方空闲采样确认未分配。 | `dev-doc/colab-phase0-review/evidence/acceptance/P2/live-5f1884ae724a4d37b657e57af0ffd243.ndjson.json` |
| P2/l4-recovery-metering | 官方 before 与 after 读数齐全，after 为空闲，按差额记录。 | `dev-doc/colab-phase0-review/evidence/acceptance/P2/usage-5f1884ae724a4d37b657e57af0ffd243.json` |

- P0 A100 的创建操作结束于 gRPC 9（`FAILED_PRECONDITION`）。具体原因未取得，未分配。
- 第三次 A100 读取到已归属的 `NO_RUNTIMES`。早先两次的 gRPC 9 均缺乏可归属的原因详情，各自记录保持原样。
- P0 L4 创建耗时 18.35 秒。实测 NVIDIA L4 显存 23034 MiB，RAM 56863301632 字节，可用盘 252951638016 字节，活跃费率 2.33 CU/h。
- P2 CPU 原代理到期前 9.336 秒启动，到期后 8.667 秒完成。累计 5165 个工作单元，到期前 2613，到期后 2551，跨边界 1 个。旧 OAuth 返回 401，刷新和新令牌只读请求均返回 200。旧代理凭据返回 404。官方面板观察差额 0.08 CU。
- P2 首次续接的 Standard L4 申请以 gRPC 9 终止，确认未分配。P0 已实得 L4 的记录仍独立保留，后续补测另列。
- L4 补测也读取到已归属的 `NO_RUNTIMES`，两次 GET 404 和官方空闲读数确认未分配。P2 的通过范围是 CPU 双到期与在途任务验证。

P1 的通过范围为公开只读 API。GPU 分配、在途任务与 H3 分别按各自回执判断。

## A100 查因脚本版本

- 历史查因实跑版。`dev-doc/colab-phase0-review/acceptance-source/P0/history/executed/scripts/read_a100_operations.py`，源 SHA-256 `c0a92542d0e693ac2427b0db846713339936b7e42a6bb25c4884d8c680e6cb9d`。
- 实际用于第三次 A100 和 L4 补测的原因筛选依赖。`dev-doc/colab-phase0-review/acceptance-source/P0/history/revised/scripts/read_a100_operations.py`，源 SHA-256 `964b96352f22b5b998c552c48ccb40d32b9fc22d90843ad36abbcf240f4d7bb4`。

## GPU 串行补测的执行源码

- 实跑适配或其实际依赖。`dev-doc/colab-phase0-review/acceptance-source/GPU-supplement/scripts/supplement_gpus.py`，源 SHA-256 `d5157efe6791c464ac41077b833d0c696ca333ca5087c919d8329a63116584ff`。
- 对应离线用例。`dev-doc/colab-phase0-review/acceptance-source/GPU-supplement/tests/test_supplement_gpus.py`，源 SHA-256 `80f98c2f2cc9166e773b2e19407f845d53e32b25e2c234cb6df49a886c7427bc`。
- 实跑适配或其实际依赖。`dev-doc/colab-phase0-review/acceptance-source/GPU-supplement/scripts/sample_a100.py`，源 SHA-256 `c740f24bbbc3d46c453beb09c56d1186080bc0ee008210fa6b4e073861a79f17`。
- 实跑适配或其实际依赖。`dev-doc/colab-phase0-review/acceptance-source/GPU-supplement/scripts/local_browser.py`，源 SHA-256 `6d0a19cfab9a5e04ebc0f89b42c9f75e615687c2dc67a82ac75a6357ccf9a66a`。
- 对应离线用例。`dev-doc/colab-phase0-review/acceptance-source/GPU-supplement/tests/test_sample_a100.py`，源 SHA-256 `315677951a8fad65d005f0b50a570ae7d5ce6070a7cddebfa7bea17127721a7e`。
- 两张补测均加载已审候选 `candidate/scripts/gpu_inventory.py`。源 SHA-256 `b7e418a3da184ad7ab35035b0cbd8bb6fbfcb7a24cc15acc9137b5b460f46d2f`。

- 串行终态在 `dev-doc/colab-phase0-review/evidence/acceptance/P2/gpu-supplement-summary.json`。只收录与两张卡现场回执一致的最终结构化状态和累计 CU 差额。

- A100 和 L4 补测共用一次付费 OAuth，逐卡独立收尾。官方面板从 P0 起始到全部补测结束观察差额 0.08 CU，补测两卡的累计可见差额 0 CU。


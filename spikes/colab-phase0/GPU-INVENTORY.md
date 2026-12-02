# Colab Phase 0 GPU 盘点

按单个规格在获准的 Colab 测试账号测量分配耗时、实际 GPU 型号、显存、运行时可见 RAM 和 `/content` 可用磁盘。每轮只申请一个独占实例，通过认证的 Jupyter 连接执行固定硬件检查，在释放确认后再读取官方面板。与 [Phase 0 凭据到期复验](EXPIRY.md) 共用官方面板读数检查、预算计算和同一种 JSON 格式。依赖沿用 [Phase 0 README](README.md#通道-b-独立复验) 的隔离 Python 环境。

## 离线自测

```powershell
python -B -m unittest discover -s spikes/colab-phase0 -p 'test_*.py' -v
python -B spikes/colab-phase0/probe.py gpu-inventory --help
```

## 获准后操作

打开 Colab 官方资源面板，确认测试账号已经结束其他会话。CLI 的 `--remaining-approved-cu` 是此前实测和预留扣减后的当前授权余额，最多 100 CU。准备两个不同 UUID，用于独占实例创建和实例异常时的人工定位。选择 `--gpu both` 时在一次 OAuth 授权中依次验证 A100 和 L4。只测一张时选择 `--gpu A100` 或 `--gpu L4` 并省略 `--second-run-id`。优先选择合资格的 `standard`，其次选择合资格的 `highmem`，可用 `--shape highmem` 锁定规格。

```powershell
$ColabQuotaProject = Read-Host '获准的配额项目 ID'
$ColabBudget = Read-Host '扣减此前实测和预留后的授权 CU'
$ColabGpuRunA = [guid]::NewGuid().ToString()
$ColabGpuRunL = [guid]::NewGuid().ToString()

& $ColabProbePython -B spikes/colab-phase0/probe.py gpu-inventory --quota-project $ColabQuotaProject --gpu both --run-id $ColabGpuRunA --second-run-id $ColabGpuRunL --remaining-approved-cu $ColabBudget --usage-dir $ColabEvidence
```

CLI 在 `--usage-dir` 独占创建 `live-<首个 UUID 无横线>.ndjson`，每条阶段信息即时写入。

上方 `probe.py gpu-inventory` 直接入口从终端读取 Client ID 和 Client Secret。已签核的 QA 稳定版串行入口支持两种均已实机使用的本机文件方式，择一传入 `--oauth-desktop-json $DesktopJsonPath`（Google Desktop 客户端 JSON）或 `--oauth-env-file $ColabEnvPath`（本机 UTF-8 `.env`）。系统浏览器继续完成 Desktop OAuth 授权。 [ComfyUI 后续盘点](EXPIRY.md#一次授权依次运行短项和可选在途长测) · [CPU 在途后盘点](EXPIRY.md#一次授权依次验证-cpu-在途a100-和-l4)

监控时从该文件读取 `gpu_inventory_start` 对应的当前卡和 `usage_checkpoint_wait` 对应的采样点。已有同名文件时使用新的 UUID。逐卡核对 `gpu_inventory_final` 的释放状态，最后核对 `gpu_inventory_series` 和 `gpu_live_final`。

如果官方规格资格明确不支持当前 GPU 或指定 shape，`gpu_inventory_unavailable` 记录尚未申请实例。只在此情况下，双卡序列可继续测下一张，整体状态仍为不完整。申请结果、实例归属、预算或释放状态异常时结束序列。
每张卡使用独立的 `usage-<本轮 UUID 无横线>.json`，放在既有证据目录。用 [到期复验里的 Save-ColabUsage](EXPIRY.md#同一次授权观察实例凭据和-oauth-到期) 写入本轮 `before`、`active`、`after`。两张卡的 UUID 与该函数使用的文件路径对应，每次更新保留同一文件中的已有检查点。

| 检查点 | 观察时点 | 通过条件 |
| --- | --- | --- |
| `before` | 每张卡申请前，L4 的采样时间在 A100 的释放后采样之后 | 0 个有效会话，0 CU/h，面板有可用额度，授权预算仍有余额 |
| `active` | 新实例确认后，收到 `usage_checkpoint_wait` 的 `active` 提示 | 1 个有效会话，取得实际正费率，已观察的用量加保守剩余时间投影在授权范围内 |
| `after` | 原实例 GET 404，收到 `usage_checkpoint_wait` 的 `after` 提示 | 0 个有效会话，0 CU/h，余额与此前采样一致或递减，累计观察量在授权预算内 |

首次运行中采样最多等待 75 秒，且从申请起最多 120 秒到开始释放。收到有效采样立即查硬件并释放。官方面板初始显示 0 会话时可以刷新一次，错过窗口会进入释放流程。已确认归属的实例通过 DELETE 并在 24 秒清理窗口内回读原 ID。申请结果不明时沿用短测的原操作归属核对。任一卡失败或清理状态不明均结束本次序列。释放后的面板采样沿用 150 秒窗口，第二张卡要等第一张得到原 ID GET 404 和面板 `after` 两项证据。

预算在申请前依据授权余额、官方空闲面板和 API 检查放行。首次费率由运行中面板提供。投影只用于判断能否继续执行，并沿用 60 秒清理余量。实际用量根据面板余额变化及显示精度单独记录，两个实例累计从第一张申请前的基线计量。官方数据若暂未计入消耗，观察到 0 CU 表示当前读数。

`create_operation.elapsed_seconds` 含原 ID 预检和本轮分配确认。`gpu_inventory` 记录 GPU 型号、显存 MiB、RAM 字节和可用磁盘字节。消费版 Colab 的公共 Runtime 结构目前没有实例区域字段，回执写 `region=unavailable`。H3 权重及模型性能继续在许可覆盖的实机条件下另行验证。 [Colab Runtime](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes) · [GPU 规格资格](https://developers.google.com/colab/api/reference/rest/v1beta/runtimespecs/list)

## 2026-11-30 官方 Notebook 网页实机（UTC）

| 网页申请 | 结果 | Colab 官方资源面板 |
| --- | --- | --- |
| A100 Standard（高 RAM 关闭） | 17:11:20.509 申请。17:13:06.620 确认网页提示「无法使用带有 GPU 的后端。要使用不带加速器的运行时吗？」已取消回退。 | 200.08 CU 可用、0 CU/h、0 个会话。 |
| L4 高 RAM | 17:13:25.938 申请。网页提示「所选的 GPU 类型不可用。您现在已连接到 T4。」Notebook 单元格实际读到 **Tesla T4，显存 15,360 MiB**，运行时可见 RAM 为 54,750,384,128 字节，`/content` 可用磁盘为 252,951,633,920 字节。 | 运行中为 200.08 CU 可用、1.87 CU/h、1 个会话。17:15:39.052 请求断开并删除该独占实例，17:15:50.310 面板显示 200.08 CU 可用、0 CU/h、0 个会话。 |
| G4 High-RAM（Pro） | 网页可单选 G4，高 RAM 已勾选且锁定。17:18:20.160 申请，17:23:05.558 关闭临时页面时仍显示「正在分配运行时」。约 285 秒的观测窗口内未取得 G4 或新的单元格输出。 | 关闭前会话管理显示「没有正在进行的会话」。17:23:32.722 新开的官方资源页显示 200.08 CU 可用、0 CU/h、0 个有效会话。 |

T4 的单元格采样约为 17:15:12.904，距 L4 的网页申请约 107 秒。这段用时覆盖申请、回退和取样。释放后的面板余额快照与运行中一致，最终扣费仍待核对。

本轮记录了 A100 网页申请未成功、L4 请求回退至 T4 后的硬件与会话释放，以及 G4 在约 285 秒内未取得实机。该网页轮次未调用公共 API。 [后续 A100 公共 API 实机](#2026-12-01-a100-公共-api-实机utc8)

脱敏回执位于主工作区 `.tmp/colab-phase0-qa/ui-gpu-inventory-2026-11-30.json`，SHA-256 为 `c3127c37e9800b293d712a7cdfc67640418f85a10f00ec5bf8b7be59a0ff6cee`。

## 2026-12-01 A100 公共 API 实机（UTC+8）

本次账号在公共规格接口具备 A100 Standard 资格，申请前 API 列表显示 0 个运行时。创建的长运行操作（LRO）以 gRPC 9（`FAILED_PRECONDITION`）结束。本次脱敏回执只保留状态码，具体原因未获证实。按原请求的实例 ID 回读时实例不可见，探针未确认创建或归属，也未执行 DELETE。本轮未成功分配 A100，当前供应量仍未知。 [Colab 创建接口](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes/create) · [规格资格](https://developers.google.com/colab/api/reference/rest/v1beta/runtimespecs/list)

官方资源面板在申请前 04:58:51.231 显示 200.08 CU、0 CU/h、0 个有效会话。项目负责人在申请后于 04:59:56.855 刷新官方 Notebook 资源面板，独立观察到相同读数。按面板当时精度，余额为 200.08 → 200.08 CU。

脱敏 API 与面板回执位于主工作区 `.tmp/colab-phase0-qa/live-29069491f23546298b5319d22c966ef2.ndjson` 和 `.tmp/colab-phase0-qa/usage-29069491f23546298b5319d22c966ef2.json`。

## 源码证据

- 本次工作树 probe.py 的 SHA-256 为 8a2a31d47f8e7c2ecfdf9ab14e775ab0de4a42d208224384dd038dd08993299d，gpu_inventory.py 为 00440349eb12b177021aab10c0d65b531f4f7d045605430b4abd8ba66cd0e588。A100 已通过公共 API 尝试创建，A100 和 L4 的成功分配仍待实机确认。 [A100 公共 API 实机](#2026-12-01-a100-公共-api-实机utc8)
- 已归档的 CPU 通道 B 使用此前的 probe.py，SHA-256 为 01819d21ff9d50cd45989d95cd1cfa294fe8b4422f1b8d03c34eb59708593cc5。

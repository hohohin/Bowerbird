# Colab Phase 0 凭据到期复验

两个入口共用 Phase 0 探针的 Desktop OAuth PKCE、已审 `probe.py` 摘要和隔离 Python 环境。实际运行由获准操作员在交互终端完成。OAuth Client Secret 由终端隐式输入，access token 和 refresh token 只保存在进程内存。每次复验使用新 UUID，脱敏日志写入 `--evidence-dir` 内对应的 `live-<UUID 无横线>.ndjson`。 [Phase 0 探针](README.md#通道-b-独立复验) · [Google Desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app)

## 仅验证 OAuth

`check_expiry.py` 默认在授权后立即刷新，然后查回 Subscription。一旦指定 `--cross-access-expiry`，它在 Google 返回的原 access token `expires_in` 过去 5 秒后，先用原 token 请求 Subscription，再用官方 OAuth endpoint 刷新并用新 token 请求。原请求应为 401，新请求应为 200。等待默认最多 4200 秒，真实到期点超出操作员设置的等待窗口会直接结束。此入口只调用 OAuth 和 Subscription 接口。

以下示例沿用主 README 中的 Python、证据目录、专用项目 ID 和已审摘要变量。在仓库根目录运行。

```powershell
$ColabProbeId = [guid]::NewGuid().ToString()
& $ColabProbePython -B spikes/colab-phase0/check_expiry.py --quota-project $ColabQuotaProject --probe-sha256 $ApprovedProbeSha --evidence-dir $ColabEvidence --run-id $ColabProbeId --cross-access-expiry --max-access-wait-seconds 4200
```

## 同一次授权观察实例凭据和 OAuth 到期

`check_proxy_expiry.py` 最多申请一台独占 CPU 实例。它在同一 OAuth 会话中完成短 B 合成转发，按原 OAuth 到期点和 `connectionInfo.expireTime` 安排取证。先用 `GetRuntime` 获取候选凭据，在确认超过最初的连接凭据到期点之后，用候选凭据读取原实例已经产出的合成文件并比对内容。旧代理凭据的 HTTP 状态、提前获取的凭据能否回读，以及到期后重新 `GetRuntime` 能否补救，均独立记录。出现自然空闲回收时保留其证据。已证实无本次实例或已释放的情况下，仍可在同一次授权中等待 OAuth 到期并单独验证刷新。 [Colab 连接信息](https://developers.google.com/colab/api/reference/rest/v1beta/runtimes#ConnectionInfo)

事先在同一获准账号的 Colab 官方资源面板确认有额度和 0 个有效会话。将每次观察的余额、每小时 CU 费率和有效会话数写到操作员的 JSON 文件。`--usage-file` 可显式指定路径，缺省为 `--evidence-dir` 下的 `usage-<UUID 无横线>.json`。建议和 NDJSON 放在同一个仓库外目录，文件只包括下列字段。

| JSON 键 | 采样时点 | 预期会话数 |
| --- | --- | --- |
| `before` | 提示时仍在 5 分钟内的读数可直接使用。若已过时或缺失，在 `before` 提示后重新采样 | 0，且费率为 0 CU/h |
| `active` | 收到 `usage_checkpoint_wait` 的 `active` 提示后 | 1 |
| `mid` | 收到 `usage_checkpoint_wait` 的 `mid` 提示后 | 1。若官方面板为 0，脚本会读取原实例确认是否提前回收 |
| `after` | 释放确认后，收到 `usage_checkpoint_wait` 的 `after` 提示 | 0 |

在第二个 PowerShell 终端填录。每次通过同一个 `$ColabProbeId` 定位本轮文件，保存先前的行。`Save-ColabUsage` 三个数值参数依次为余额、每小时费率和会话数。示例读数仅用于演示格式，实机填写当前面板读数。

```powershell
$ColabProbeId = [guid]::NewGuid().ToString()
$ColabUsagePath = Join-Path $ColabEvidence ('usage-' + ([guid]$ColabProbeId).ToString('N') + '.json')
$ColabUsageRows = [ordered]@{}
function Save-ColabUsage($Stage, [decimal]$Balance, [decimal]$Rate, [int]$Sessions) {
    $ColabUsageRows[$Stage] = [ordered]@{
        source = 'google_colab_resources'
        captured_at = [DateTimeOffset]::UtcNow.ToString('o')
        balance_cu = $Balance
        cu_per_hour = $Rate
        active_sessions = $Sessions
    }
    $PendingUsage = $ColabUsagePath + '.next'
    $ColabUsageRows | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $PendingUsage -Encoding utf8
    if ([System.IO.File]::Exists($ColabUsagePath)) {
        [System.IO.File]::Replace($PendingUsage, $ColabUsagePath, [NullString]::Value)
    } else {
        [System.IO.File]::Move($PendingUsage, $ColabUsagePath)
    }
}
Save-ColabUsage before 200 0 0
```

将同一 UUID 和使用量路径传给复验终端。每轮传入当前仍获准使用的 CU 子预算。`--wall-limit-seconds` 包括运行中采样及到期等待，到时开始释放。授权完成后若 `before` 仍缺失或已过时，最多等待 150 秒采集新读数，超时即取消本轮实例申请。运行中或释放后的每次采样也最多等待 150 秒，实际采样须晚于对应提示。若命令选择在两个终端运行，须先把 UUID 和文件位置设置为第一段所示的同一值。

```powershell
& $ColabProbePython -B spikes/colab-phase0/check_proxy_expiry.py --quota-project $ColabQuotaProject --probe-sha256 $ApprovedProbeSha --evidence-dir $ColabEvidence --run-id $ColabProbeId --usage-file $ColabUsagePath --remaining-approved-cu 2 --wall-limit-seconds 4200
```

预算检查根据人工提交的官方面板余额和费率投影，并为清理预留 60 秒。面板读数延迟或两次之间费率变化会影响这个估算。`combined_expiry_summary` 分别记录计量、回收、OAuth 和代理凭据的结果。只由 `delete_readback` 的 404 确认释放。缺少释放后账单、余额上升或总消耗超过授权会保留不完整状态。若释放未确认，按 UUID 在同一测试账号检查原实例。

默认工况观察空闲间隔后原合成产物能否回读，`in_flight_verified=false`。

## 可选的在途提交和轮询

在获准进行本工况的独占 CPU 试验中，使用新 UUID，完成新的四次计量，并向相同命令追加 `--in-flight`。这一工况在原连接凭据到期前约 9 秒发出一条 `/prompt`。夹具处理固定合成输入，生成 96 个工作单元的 SHA-256 清单摘要，运算窗口为 60 秒。旧连接取得同一 `prompt_id` 的 `running` 状态后关闭。原到期点过去后，脚本使用到期前取得的候选凭据和同一实例主机公钥重新建立 SSH 转发，只查询这个任务的 `/history`。整个运行只有一次提交机会，远端拒绝第二次 POST，主机端遇到未知提交响应也结束本次证明。

`inflight_result` 记录服务端开始、完成时刻相对于原到期点的偏移，以及已完成单元和服务端收到的提交次数。旧边界前没有观察到 `running`、任务过早完成、超时、读回的进度回退或实例提前回收，均不会标记 `in_flight_verified=true`。此工况仅覆盖模拟任务的 HTTP 轮询续接，独立的事件 WebSocket 重连和真实 H3 仍须另行实测。

## 一次授权依次验证 CPU 在途、A100 和 L4

同时获准进行这三项测试时，可以在 `--in-flight` 命令中指定 A100、L4 的两个新 UUID，并为 CPU 指定低于总额度的子预算。`--remaining-approved-cu` 指扣除既往消耗后本序列的总授权余额。GPU 初始余额沿用 CPU 的 `before`，并拒绝早于或等于上一阶段结束采样的读数。CPU 释放后才计入的消耗也会从总额扣除。

```powershell
$ColabProbeId = [guid]::NewGuid().ToString()
$ColabGpuA100 = [guid]::NewGuid().ToString()
$ColabGpuL4 = [guid]::NewGuid().ToString()
$ColabTotalCu = Read-Host '本序列剩余获准 CU，须大于下方 CPU 子预算 2 CU'

# 使用 CPU UUID 将 before 写入 usage-<UUID 无横线>.json，或在终端出现 before 提示后更新。
& $ColabProbePython -B spikes/colab-phase0/check_proxy_expiry.py --quota-project $ColabQuotaProject --probe-sha256 $ApprovedProbeSha --evidence-dir $ColabEvidence --run-id $ColabProbeId --in-flight --cpu-approved-cu 2 --remaining-approved-cu $ColabTotalCu --wall-limit-seconds 4200 --gpu-run-ids $ColabGpuA100 $ColabGpuL4
```

CPU 通过、原实例回读 404、CPU 脱敏收据已写入，且官方面板为 0 个会话和 0 CU/h 后，GPU 阶段才复用同一授权进程内的 access token。两个 GPU 使用各自的计量 JSON，并在独立于 CPU 的 `live-<A100 UUID 无横线>.ndjson` 写盘点记录。`gpu_inventory_start` 给出当前卡与 UUID。按提示为每张卡采集新的 `before`、`active`、`after`，在 A100 清理和空闲基线确认后进入 L4。A100 明确无资格时记录并跳过本次分配，然后检查 L4。 [GPU 盘点采样](GPU-INVENTORY.md#获准后操作)

CPU 回执的 `live_final` 只代表 CPU。GPU 阶段读 `gpu_live_final`，`gpu_inventory_series.observed_cu_includes_cpu=true` 表示消耗按三段共用的 CPU 初始余额计算。整个序列的终端结论是 `colab_serial_final` 和退出码。

## 离线验证

```powershell
& $ColabProbePython -B -m unittest discover -s spikes/colab-phase0 -p 'test_check*expiry.py' -v
& $ColabProbePython -B spikes/colab-phase0/check_expiry.py --help
& $ColabProbePython -B spikes/colab-phase0/check_proxy_expiry.py --help
```

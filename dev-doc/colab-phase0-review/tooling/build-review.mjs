import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validatePlan, validateRoundEvidence } from './validate-round.mjs';

const [repository, worktree, destination, ...extra] = process.argv.slice(2);
if (!repository || !worktree || !destination || extra.length) {
  throw new Error('Usage: node build-review.mjs <main-checkout> <phase0-worktree> <new-output-directory>');
}
const repo = resolve(repository);
const tree = resolve(worktree);
const output = resolve(destination);
const prefix = 'dev-doc/colab-phase0-review';
const { allowedFile, redact, digest, validateSnapshot, callTool } = await import(
  pathToFileURL(join(repo, 'apps/code-reader-mcp/core.mjs')).href
);

const stable = `check_b_forward.py check_bridge.py check_comfy_cloud.py check_comfy_followup.py
check_expiry.py check_inflight.py check_proxy_expiry.py comfy_cpu_guest.py EXPIRY.md gpu_inventory.py
GPU-INVENTORY.md probe.py README.md requirements-live.txt run_live.py test_b_probe.py
test_check_comfy_cloud.py test_check_comfy_followup.py test_check_expiry.py test_check_inflight.py
test_check_proxy_expiry.py test_colab_serial.py test_desktop_credentials.py test_gpu_inventory.py
test_probe.py test_transport_recovery.py`.split(/\s+/);

const sources = {
  'reuse-authoring': `check_b_forward.py check_bridge.py check_expiry.py check_inflight.py check_proxy_expiry.py
  EXPIRY.md gpu_inventory.py probe.py run_live.py test_check_expiry.py test_check_proxy_expiry.py
  test_colab_serial.py test_gpu_inventory.py test_probe.py`,
  qa: `check_b_forward.py check_bridge.py check_expiry.py check_proxy_expiry.py recover_8637620e.py
  run_live.py test_check_expiry.py test_check_proxy_expiry.py`,
  'comfy-native': 'README.md smoke.py',
  'approved-restore': 'gpu_inventory.py probe.py test_gpu_inventory.py',
  authoring: 'probe.py README.md test_probe.py',
  'before-authoring': 'check_proxy_expiry.py EXPIRY.md test_check_proxy_expiry.py',
  'cloud-comfy-authoring': 'check_comfy_cloud.py comfy_cpu_guest.py probe.py test_check_comfy_cloud.py',
  'comfy-followup-authoring': 'check_comfy_followup.py probe.py test_check_comfy_followup.py',
  'desktop-input-authoring': 'check_expiry.py EXPIRY.md run_live.py test_desktop_credentials.py',
  'expiry-authoring': 'check_expiry.py check_proxy_expiry.py EXPIRY.md test_check_expiry.py test_check_proxy_expiry.py',
  'inflight-authoring': `check_inflight.py check_proxy_expiry.py EXPIRY.md smoke_inflight.py
  test_check_inflight.py test_check_proxy_expiry.py`,
  'inflight-fix-authoring': `check_comfy_followup.py check_inflight.py check_proxy_expiry.py EXPIRY.md gpu_inventory.py
  probe.py run_live.py test_check_comfy_followup.py test_check_expiry.py test_check_inflight.py test_check_proxy_expiry.py
  test_colab_serial.py test_gpu_inventory.py`,
  'oauth-ready-authoring': 'EXPIRY.md run_live.py test_desktop_credentials.py',
  'recovery-authoring': `check_expiry.py check_inflight.py check_proxy_expiry.py EXPIRY.md probe.py test_check_expiry.py
  test_check_proxy_expiry.py test_colab_serial.py test_transport_recovery.py`,
  'serial-authoring': 'check_proxy_expiry.py EXPIRY.md gpu_inventory.py test_check_proxy_expiry.py test_colab_serial.py',
};

const live = {
  '08d2c099ca0446d080d2e388bdcf1636': 'A return 404; B WebSocket upgrade capability; runtime released',
  '29069491f23546298b5319d22c966ef2': 'A100 LRO GRPC_9; candidate not visible; precise release unconfirmed in that run',
  '3cd3a7d544ab46429e3f95f6ff5152e3': 'Public REST, Jupyter file and kernel work; A proxy 404; runtime released',
  '476b29afb3c543209f6eddb91140d1c0': 'B data-plane subchecks pass; aggregate runner error; runtime released',
  '68786af8990a4cad95186bd2eb26aada': 'B synthetic HTTP and WebSocket forward verified; runtime released',
  '69541bec5d234a3cabd18b07b710b8e9': 'Dependency stage only; no later result recorded',
  '716b009d4b294ce6b9e1910b9a5fa03e': 'Operator interrupted OAuth; no CPU attempt',
  '83cd3949f0c84ed4974cf1c3870337aa': 'OAuth callback timeout; no CPU attempt',
  '8637620ea5a04a41876f5945458c6371': 'First long run; transport/control failed; separate UI release evidence',
  '98625b6d949241a8b9f5267e98cd8558': 'Real cloud ComfyUI no-weight PNG protocol and CPU release verified',
  e806a097d2cb4585930eb7485e6055d5: 'OAuth and proxy reattachment verified; original synthetic job did not finish; runtime released',
};
const usage = {
  '29069491f23546298b5319d22c966ef2': 'Official A100 before and after idle readings',
  '5a2f20cfe45f43d5b0505f607028ffb9': 'Before reading only; no success or charge inferred',
  '8637620ea5a04a41876f5945458c6371': 'Before, active and mid; after is a separate UI release receipt',
  '98625b6d949241a8b9f5267e98cd8558': 'Official before, active and after readings for cloud ComfyUI',
  e806a097d2cb4585930eb7485e6055d5: 'Official four readings for the second long CPU probe',
};
const extraReceipts = {
  '.tmp/colab-phase0-qa/ui-gpu-inventory-2026-11-30.json': 'Browser evidence: A100 unavailable, L4 fell back to T4, G4 unobserved; no public API proof',
  '.tmp/colab-phase0-qa/ui-release-8637620ea5a04a41876f5945458c6371.json': 'Official UI confirms zero sessions; separate from API 401',
  '.tmp/colab-phase0-comfy-native/run-0c6dfd79b8eb40aea89cad1941982f92/receipt.json': 'Local real ComfyUI returned history; no validated view or PNG in this first attempt',
  '.tmp/colab-phase0-comfy-native/run-86c8525d89a74da08faefd07df200124/receipt.json': 'Local real ComfyUI view and PNG verified; listener closed',
  '.tmp/colab-phase0-cloud-comfy-authoring/local-5e682841fe3d4accacc7b94125399f53/receipt.json': 'Local real ComfyUI port check, 131-byte upload readback and 357-byte output; process and listener closed',
};

const roundTools = {
  P0: ['colab-phase0-p0-chain', ['check_p0_gpus.py', 'test_check_p0_gpus.py']],
  'P0/history': ['colab-phase0-a100-diagnosis', ['test_read_a100_operations.py']],
  P1: ['colab-phase0-external-inspect', ['inspect_external.py', 'test_inspect_external.py']],
};
const a100HistoryRuntimePath = '.tmp/colab-phase0-a100-diagnosis/read_a100_operations.py';
const verifiedHistoryScripts = [
  {
    sourcePath: '.tmp/colab-round-acceptance-authoring/provenance/a100-history-executed/read_a100_operations.py',
    folder: 'executed', sha256: 'c0a92542d0e693ac2427b0db846713339936b7e42a6bb25c4884d8c680e6cb9d',
    state: 'executed', evidenceSlot: 'P0/a100-history', description: '历史查因实跑版',
  },
  {
    sourcePath: a100HistoryRuntimePath,
    folder: 'revised', sha256: '964b96352f22b5b998c552c48ccb40d32b9fc22d90843ad36abbcf240f4d7bb4',
    state: 'revised_pending_receipt', evidenceSlot: 'P0/a100-third', description: '第三样本的原因筛选修订版，待实机回执',
  },
];
const verifiedSupplementSources = {
  '.tmp/colab-phase0-gpu-supplement/supplement_gpus.py': 'd5157efe6791c464ac41077b833d0c696ca333ca5087c919d8329a63116584ff',
  '.tmp/colab-phase0-gpu-supplement/test_supplement_gpus.py': '80f98c2f2cc9166e773b2e19407f845d53e32b25e2c234cb6df49a886c7427bc',
  '.tmp/colab-phase0-a100-diagnosis/sample_a100.py': 'c740f24bbbc3d46c453beb09c56d1186080bc0ee008210fa6b4e073861a79f17',
  '.tmp/colab-phase0-a100-diagnosis/local_browser.py': '6d0a19cfab9a5e04ebc0f89b42c9f75e615687c2dc67a82ac75a6357ccf9a66a',
  '.tmp/colab-phase0-a100-diagnosis/test_sample_a100.py': '315677951a8fad65d005f0b50a570ae7d5ce6070a7cddebfa7bea17127721a7e',
};
const supplementInventoryDigest = 'b7e418a3da184ad7ab35035b0cbd8bb6fbfcb7a24cc15acc9137b5b460f46d2f';

const projectId = /\bbowerbird-colab-qa-[0-9]+\b/gi;
const winPrivatePath = /\b[A-Z]:[\\/]+(?=[^\s'"`<>|,);])[A-Za-z0-9_.~@\-\\/ ]*[A-Za-z0-9_.~@\-\\/]/gi;
const userHome = /(?:\/Users\/|\/home\/|\\\\[A-Za-z0-9_.-]+\\[A-Za-z0-9_.-]+\\)[^\s'"`<>|,);]+/gi;
const email = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const googleCredential = /\b(?:AIza[A-Za-z0-9_-]{30,}|ya29\.[A-Za-z0-9_-]{15,}|1\/\/[A-Za-z0-9_-]{15,}|GOCSPX-[A-Za-z0-9_-]{14,}|\d{6,}-[a-z0-9_-]{14,}\.apps\.googleusercontent\.com)\b/gi;
const signedUrl = /(?:https?|wss?):\/\/[^\s'"`<>]+[?&](?:X-(?:Goog|Amz)-Signature|access_token|refresh_token|signature|sig)=[^\s'"`<>]+/gi;
const assignedMachine = /("(?:host(?:name)?|machine_name|computer_name|local_username|account_email)"[ \t]*:[ \t]*")[^"\r\n]+/gi;
const identity = /^\d{6,}-[a-z0-9_-]{14,}\.apps\.googleusercontent\.com$/i;
const balanceField = /^balance(?:_[a-z]+)*_cu$/;
const absoluteBalances = new Set();
const promptAliases = new Map();
const dynamicPorts = new Set();
const protectedReceiptDigests = new Set();
const hexDigest = /\b[a-f0-9]{64}\b/gi;

function visitObject(value, visit) {
  if (Array.isArray(value)) { for (const item of value) visitObject(item, visit); }
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      visit(key, item);
      visitObject(item, visit);
    }
  }
}

function parseEvidence(source, encoding) {
  return encoding === 'ndjson-as-array' ? source.trimEnd().split('\n').map(line => JSON.parse(line)) : JSON.parse(source);
}

function evidenceCopy(document, scope, changes) {
  function changed(kind) { changes[kind] = (changes[kind] ?? 0) + 1; }
  visitObject(document, (name, value) => {
    if (balanceField.test(name) && Number.isFinite(value)) absoluteBalances.add(value);
    if (name === 'prompt_id' && typeof value === 'string' && !promptAliases.has(value)) {
      promptAliases.set(value, `prompt-${promptAliases.size + 1}`);
    }
    if (scope === 'local-receipt' && name === 'port' && Number.isInteger(value) && value !== 8188) dynamicPorts.add(value);
  });

  const baseline = scope === 'live-receipt'
    ? document.find(row => row.checkpoint === 'before' && Number.isFinite(row.balance_cu))?.balance_cu
    : scope === 'metering' ? document.before?.balance_cu : undefined;
  const wasBaseline = scope === 'metering' ? document.before : undefined;

  function project(value) {
    if (Array.isArray(value)) return value.map(project);
    if (value === null || typeof value !== 'object') return value;
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (balanceField.test(key) && Number.isFinite(item)) {
        result[key] = 'redacted';
        changed('evidence_absolute_cu');
      } else if (key === 'prompt_id' && promptAliases.has(item)) {
        result[key] = promptAliases.get(item);
        changed('evidence_prompt_alias');
      } else if (scope === 'local-receipt' && key === 'port' && dynamicPorts.has(item)) {
        result[key] = 'redacted';
        changed('evidence_local_port');
      } else result[key] = project(item);
    }
    if (Number.isFinite(baseline) && Number.isFinite(value.balance_cu)
        && (scope === 'metering' ? value !== wasBaseline : value.checkpoint && value.checkpoint !== 'before')) {
      result.consumed_since_before_cu = Number((baseline - value.balance_cu).toFixed(8));
      changed('evidence_added_cu_delta');
    }
    return result;
  }
  const view = project(document);
  const coreProjection = (key, value) => balanceField.test(key) || ['prompt_id', 'port', 'consumed_since_before_cu'].includes(key)
    ? undefined : value;
  assert.deepEqual(JSON.parse(JSON.stringify(view, coreProjection)), JSON.parse(JSON.stringify(document, coreProjection)));
  return view;
}

function sanitize(text, sourcePath) {
  const changes = {};
  function replace(kind, pattern, replacement) {
    text = text.replace(pattern, (...match) => {
      const safe = typeof replacement === 'function' ? replacement(...match) : replacement;
      if (safe !== match[0]) changes[kind] = (changes[kind] ?? 0) + 1;
      return safe;
    });
  }
  replace('test_project_id', projectId, 'example-colab-qa');
  replace('private_windows_path', winPrivatePath, 'REDACTED_LOCAL_PATH');
  replace('private_home_path', userHome, 'REDACTED_LOCAL_PATH');
  replace('email', email, value => /\.(?:test|example|invalid)$/i.test(value) ? value : 'REDACTED_EMAIL');
  replace('google_credential', googleCredential, value => identity.test(value) ? 'REDACTED_GOOGLE_CLIENT_ID' : 'REDACTED_GOOGLE_VALUE');
  replace('signed_url', signedUrl, 'REDACTED_SIGNED_URL');
  replace('machine_or_account_value', assignedMachine, (value, key) =>
    /"(?:127\.0\.0\.1|localhost)$/.test(value) ? value : `${key}REDACTED_IDENTITY`);
  replace('protected_receipt_digest_reference', hexDigest, value =>
    protectedReceiptDigests.has(value.toLowerCase()) ? '[原件摘要留存本机]' : value);
  if (sourcePath.endsWith('.md')) {
    let insideCode = false;
    text = text.split('\n').map(line => {
      if (line.trimStart().startsWith('```')) insideCode = !insideCode;
      if (insideCode) return line;
      return line.replace(/(?<![\d.])\d+(?:\.\d+)?(?=\s*(?:\*{0,2}\s*CU\b(?!\s*\/)|(?:到|→)\s*\d+(?:\.\d+)?\s*CU\b))/g,
        amount => {
          if (!absoluteBalances.has(Number(amount))) return amount;
          changes.narrated_absolute_cu = (changes.narrated_absolute_cu ?? 0) + 1;
          return '[余额已脱敏]';
        });
    }).join('\n');
  }
  if (sourcePath.endsWith('.py')) {
    replace('equivalent_token_cleanup_layout', /self\.client_secret = self\.refresh_token = self\.token = ""/g,
      'self.client_secret, self.refresh_token, self.token = "", "", ""');
  }
  return { text, changes };
}

function readExplicit(root, relative) {
  const parts = relative.split('/');
  let next = root;
  for (const part of parts) {
    next = join(next, part);
    if (lstatSync(next).isSymbolicLink()) throw new Error(`Linked input refused: ${relative}`);
  }
  const info = lstatSync(next);
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw new Error(`Invalid input: ${relative}`);
  return readFileSync(next);
}

function publishedSource(bucket, name) {
  if (name === 'test_desktop_credentials.py') return `${bucket}/tests/test_desktop_oauth_inputs.py.md`;
  if (name.endsWith('.py')) return `${bucket}/${name.startsWith('test_') ? 'tests' : 'scripts'}/${name}`;
  if (name.endsWith('.txt')) return `${bucket}/${name}.md`;
  return `${bucket}/${name}`;
}

const index = [];
const published = new Map();
const byBytes = new Map();
const sha = data => createHash('sha256').update(data).digest('hex');

function include(origin, scope, sourcePath, publicSuffix, encoding = 'text', finding, roundEvidence) {
  const bytes = readExplicit(origin === 'worktree' ? tree : repo, sourcePath);
  const originalSha256 = sha(bytes);
  const existing = byBytes.get(`${encoding}/${originalSha256}`);
  const publicPath = existing?.publicPath ?? `${prefix}/${publicSuffix}`;
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n/g, '\n');
  if (raw.includes('\0')) throw new Error(`Binary input refused: ${sourcePath}`);
  let content = raw;
  const evidenceChanges = {};
  if (encoding !== 'text') {
    const original = parseEvidence(raw, encoding);
    if (roundEvidence) validateRoundEvidence(roundEvidence, original, raw);
    const document = evidenceCopy(original, scope, evidenceChanges);
    content = encoding === 'ndjson-as-array' ? `[\n${document.map(row => JSON.stringify(row)).join(',\n')}\n]\n`
      : `${JSON.stringify(document, null, 2)}\n`;
  }
  const wrapped = publicSuffix.endsWith('.py.md') || publicSuffix.endsWith('.txt.md');
  const cleaned = sanitize(content, sourcePath);
  content = cleaned.text;
  if (wrapped) content = `\`\`\`${publicSuffix.endsWith('.py.md') ? 'python' : 'text'}\n${content.trimEnd()}\n\`\`\`\n`;
  const filtered = redact(content);
  if (encoding !== 'text') JSON.parse(filtered.content);
  const protectedReceipt = encoding !== 'text' && (evidenceChanges.evidence_absolute_cu || evidenceChanges.evidence_prompt_alias
    || evidenceChanges.evidence_local_port || Object.keys(cleaned.changes).length || filtered.redactedLines);
  if (protectedReceipt) protectedReceiptDigests.add(originalSha256);
  if (!allowedFile(publicPath)) throw new Error(`Reader exclusion: ${publicPath}`);
  if (!existing && published.has(publicPath)) throw new Error(`Path collision: ${publicPath}`);
  if (!existing) {
    published.set(publicPath, filtered.content);
    byBytes.set(`${encoding}/${originalSha256}`, { sourcePath, origin, publicPath });
  } else if (published.get(publicPath) !== filtered.content) {
    throw new Error(`One source digest produced different text: ${sourcePath}`);
  }
  index.push({
    origin, scope, sourcePath, publicPath, sourceBytes: bytes.length,
    ...(protectedReceipt ? { sourceSha256Omitted: true } : { sourceSha256: originalSha256 }),
    publishedSha256: digest(filtered.content), encoding: wrapped ? 'markdown-code-block' : encoding,
    privacyReplacements: { ...evidenceChanges, ...cleaned.changes }, readerRedactedLines: filtered.redactedLines,
    ...(existing ? { sameBytesAs: { origin: existing.origin, sourcePath: existing.sourcePath } } : {}),
    ...(finding ? { finding } : {}),
    ...(roundEvidence ? { acceptanceSlot: roundEvidence.id, evidenceOutcome: roundEvidence.expect } : {}),
  });
  return publicPath;
}

for (const [id, finding] of Object.entries(live)) {
  const name = `live-${id}.ndjson`;
  include('main', 'live-receipt', `.tmp/colab-phase0-qa/${name}`, `evidence/live/${name}.json`, 'ndjson-as-array', finding);
}
for (const [id, finding] of Object.entries(usage)) {
  const name = `usage-${id}.json`;
  include('main', 'metering', `.tmp/colab-phase0-qa/${name}`, `evidence/metering/${name}`, 'json', finding);
}
for (const [path, finding] of Object.entries(extraReceipts)) {
  const name = basename(path);
  const ui = name.startsWith('ui-');
  const runDirectory = path.split('/').at(-2);
  include('main', ui ? 'ui-receipt' : 'local-receipt', path,
          ui ? `evidence/ui/${name}` : `evidence/local/${runDirectory}.json`, 'json', finding);
}

const localTool = pathToFileURL(resolve(process.argv[1]));
const plan = validatePlan(JSON.parse(readFileSync(new URL('./acceptance-round.json', localTool), 'utf8')));
const supplementRecorded = plan.evidence.some(item => item.kind === 'gpu-supplement');
const roundReadout = [
  '# Colab Phase 0 本轮验收', '',
  '实机操作与官方面板采样由本轮授权的测试操作员完成。QA 工程按原回执逐项验证事实、生成脱敏副本并保留审查路径。', '',
  '| 工况 | 回执结论 | MCP 路径 |', '| --- | --- | --- |',
];
const roundDescriptions = {
  free_read_matrix_verified: '普通 Free 账号有、无配额头各三项只读 API 均返回 200。两组 Subscription 都确认 Free。',
  paid_account_control: '首次误选付费账号。六项只读 API 返回 200，Subscription 判定非 Free。仅用于对照。',
  operation_history_not_attributable: '认证与 Operations 列表均返回 HTTP 200，已翻至末页。两个目标样本都未匹配到可归属的操作，历史记录未提供原因。',
  no_allocation_confirmed: '明确未取得分配。两次原 ID GET 404，官方 after 空闲且用量记录通过。',
  no_allocation_confirmed_no_runtimes: '该次已归属创建 LRO 为 gRPC 9，ErrorInfo.reason 为 NO_RUNTIMES。两次原 ID GET 404 及官方空闲采样确认未分配。',
  hardware_verified_and_released: '目标卡真实硬件盘点通过，官方 after 空闲且原 ID GET 404，确认回收。',
  released_inventory_incomplete: '原 ID GET 404 已确认回收，硬件或计量验收未完整。',
  ineligible_no_allocation_attempted: '资格检查不通过，未申请分配。',
  in_flight_verified_and_released: '原任务只提交一次，原代理到期两侧实际完成工作，重连后取得同任务并验证最终摘要。原 ID GET 404 确认回收。',
  dual_expiry_in_flight_verified_and_released: '独立验证了 OAuth 和代理凭据的实际到期。任务只提交一次，在代理到期两侧均完成实际运算，重连后取得同一任务并重算摘要。原 ID GET 404 确认回收。',
  in_flight_verified_release_confirmed_other_gate_incomplete: '同一任务跨期完成且原 ID GET 404，独立运行的其余检查项未全部通过。',
  released_in_flight_incomplete: '原 ID GET 404 已确认回收，原任务完成或其跨期证据未完整。',
  cpu_not_allocated: '此次 CPU 未分配。具体边界见回执。',
  terminal_unverified: '已有终态回执，硬件、任务或回收仍有未验证项。',
  idle_after_recorded: '官方 before 与 after 读数齐全，after 为空闲，按差额记录。',
  four_checkpoints_with_idle_after: '官方 before、active、mid、after 四段计量齐全。活跃和中途各 1 个会话，清理后为 0 个会话及 0 CU/h。',
  before_only: '只采集官方 before。无从判断创建或费用。',
  metering_incomplete: '计量检查点不完整。按已采集读数保留。',
};
const phaseDetails = [];
for (const item of plan.evidence) {
  const json = item.kind === 'metering';
  const scope = json ? 'metering' : item.kind === 'history-read' ? 'diagnostic-receipt'
    : item.kind.startsWith('external-') ? 'external-receipt' : 'live-receipt';
  const finding = roundDescriptions[item.expect];
  assert.ok(finding);
  const path = include('main', scope, `.tmp/colab-phase0-qa/${item.file}`,
    `evidence/acceptance/${item.id.split('/')[0]}/${item.file}${json ? '' : '.json'}`,
    json ? 'json' : 'ndjson-as-array', finding, item);
  roundReadout.push(`| ${item.id} | ${finding} | \`${path}\` |`);
  if (item.id === 'P0/a100' && item.expect === 'no_allocation_confirmed') {
    const rows = JSON.parse(published.get(path));
    const final = rows.find(row => row.stage === 'gpu_inventory_final');
    if (final?.code === 'GRPC_9') phaseDetails.push('- P0 A100 的创建操作结束于 gRPC 9（`FAILED_PRECONDITION`）。具体原因未取得，未分配。');
  }
  if (item.id === 'P0/l4' && item.expect === 'hardware_verified_and_released') {
    const rows = JSON.parse(published.get(path));
    const { gpu_memory_mib: vram, ram_total_bytes: ram, disk_available_bytes: disk } = rows.find(row => row.stage === 'gpu_inventory');
    const size = rows.find(row => row.stage === 'create_operation')?.elapsed_seconds;
    const rate = rows.find(row => row.stage === 'usage_checkpoint' && row.checkpoint === 'active')?.cu_per_hour;
    if ([vram, ram, disk, size, rate].every(Number.isFinite)) {
      phaseDetails.push(`- P0 L4 创建耗时 ${size} 秒。实测 NVIDIA L4 显存 ${vram} MiB，RAM ${ram} 字节，可用盘 ${disk} 字节，活跃费率 ${rate} CU/h。`);
    }
  }
  if (item.id === 'P2/cpu' && item.expect === 'dual_expiry_in_flight_verified_and_released') {
    const rows = JSON.parse(published.get(path));
    const result = rows.find(row => row.stage === 'inflight_result');
    const charge = rows.find(row => row.stage === 'usage_delta');
    if ([result.completed_units, result.units_before, result.units_after, result.units_spanning,
      result.started_offset_seconds, result.finished_offset_seconds, charge?.consumed_cu].every(Number.isFinite)) {
      phaseDetails.push(`- P2 CPU 原代理到期前 ${Math.abs(result.started_offset_seconds)} 秒启动，到期后 ${result.finished_offset_seconds} 秒完成。累计 ${result.completed_units} 个工作单元，到期前 ${result.units_before}，到期后 ${result.units_after}，跨边界 ${result.units_spanning} 个。旧 OAuth 返回 401，刷新和新令牌只读请求均返回 200。旧代理凭据返回 404。官方面板观察差额 ${charge.consumed_cu} CU。`);
    }
  }
  if (item.id === 'P2/l4' && item.expect === 'no_allocation_confirmed') {
    const rows = JSON.parse(published.get(path));
    if (rows.find(row => row.stage === 'gpu_inventory_final')?.code === 'GRPC_9') {
      phaseDetails.push('- P2 首次续接的 Standard L4 申请以 gRPC 9 终止，确认未分配。P0 已实得 L4 的记录仍独立保留，后续补测另列。');
    }
  }
  if (item.id === 'P0/a100-third' && item.expect === 'no_allocation_confirmed_no_runtimes') {
    phaseDetails.push('- 第三次 A100 读取到已归属的 `NO_RUNTIMES`。早先两次的 gRPC 9 均缺乏可归属的原因详情，各自记录保持原样。');
  }
  if (item.id === 'P2/l4-recovery' && item.expect === 'no_allocation_confirmed_no_runtimes') {
    phaseDetails.push('- L4 补测也读取到已归属的 `NO_RUNTIMES`，两次 GET 404 和官方空闲读数确认未分配。P2 的通过范围是 CPU 双到期与在途任务验证。');
  }
}
for (const item of plan.pending) roundReadout.push(`| ${item} | 待整理最终回执。 |  |`);
roundReadout.push('', ...phaseDetails, '', 'P1 的通过范围为公开只读 API。GPU 分配、在途任务与 H3 分别按各自回执判断。', '');
for (const [phase, [folder, files]] of Object.entries(roundTools)) {
  for (const name of files) {
    include('main', 'round-source', `.tmp/${folder}/${name}`, publishedSource(`acceptance-source/${phase}`, name),
      'text', `Source used in this acceptance round for ${phase}`);
  }
}
roundReadout.push('## A100 查因脚本版本', '');
for (const version of verifiedHistoryScripts) {
  const usedInSupplement = version.state === 'revised_pending_receipt' && supplementRecorded;
  const label = usedInSupplement ? '实际用于第三次 A100 和 L4 补测的原因筛选依赖' : version.description;
  const path = include('main', 'round-source', version.sourcePath,
    publishedSource(`acceptance-source/P0/history/${version.folder}`, 'read_a100_operations.py'), 'text', label);
  const entry = index.at(-1);
  assert.equal(entry.sourceSha256, version.sha256, `Unexpected source digest for ${version.description}`);
  entry.sourceVersion = { state: usedInSupplement ? 'executed_dependency' : version.state,
    evidenceSlot: version.evidenceSlot, originalRuntimePath: a100HistoryRuntimePath };
  roundReadout.push(`- ${label}。\`${path}\`，源 SHA-256 \`${version.sha256}\`。`);
}
roundReadout.push('');
if (supplementRecorded) {
  roundReadout.push('## GPU 串行补测的执行源码', '');
  for (const [sourcePath, expected] of Object.entries(verifiedSupplementSources)) {
    const name = basename(sourcePath);
    const purpose = name.startsWith('test_') ? '对应离线用例' : '实跑适配或其实际依赖';
    const path = include('main', 'round-source', sourcePath,
      publishedSource('acceptance-source/GPU-supplement', name), 'text', purpose);
    assert.equal(index.at(-1).sourceSha256, expected, `Unexpected supplement source digest: ${name}`);
    roundReadout.push(`- ${purpose}。\`${path}\`，源 SHA-256 \`${expected}\`。`);
  }
  roundReadout.push(`- 两张补测均加载已审候选 \`candidate/scripts/gpu_inventory.py\`。源 SHA-256 \`${supplementInventoryDigest}\`。`, '');
}
const supplementSlots = ['P0/a100-third', 'P2/l4-recovery'].map(id => plan.evidence.find(item => item.id === id));
const settledAllocation = {
  hardware_verified_and_released: true, no_allocation_confirmed: false, no_allocation_confirmed_no_runtimes: false,
};
const hasSupplementSummary = supplementSlots.every(item => item && Object.hasOwn(settledAllocation, item.expect));
if (hasSupplementSummary) {
  const sourcePath = '.tmp/colab-phase0-qa/gpu-supplement.out';
  const bytes = readExplicit(repo, sourcePath);
  const selected = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(/\r?\n/)
    .filter(line => /^\{\s*"stage"\s*:\s*"gpu_supplement_final"\s*[,}]/.test(line));
  assert.equal(selected.length, 1, 'Expected exactly one GPU supplement summary event');
  const actual = JSON.parse(selected[0]);
  const closed = supplementSlots.map((slot, index) => ({ gpu: ['A100', 'L4'][index], allocated: settledAllocation[slot.expect] }));
  assert.deepEqual(actual.closed_cards, closed);
  assert.equal(actual.ok, closed[1].allocated);
  assert.ok(Number.isFinite(actual.observed_cumulative_cu) && actual.observed_cumulative_cu >= 0 && actual.observed_cumulative_cu <= 0.8);
  const excerpt = { stage: 'gpu_supplement_final', ok: actual.ok, closed_cards: closed, observed_cumulative_cu: actual.observed_cumulative_cu };
  const content = `${JSON.stringify(excerpt, null, 2)}\n`;
  const publicPath = `${prefix}/evidence/acceptance/P2/gpu-supplement-summary.json`;
  published.set(publicPath, content);
  protectedReceiptDigests.add(sha(bytes));
  index.push({ origin: 'main', scope: 'diagnostic-receipt', sourcePath, publicPath, sourceSha256Omitted: true,
    publishedSha256: digest(content), encoding: 'allowlisted-summary-event', privacyReplacements: { omitted_other_stdout: 1 },
    readerRedactedLines: 0, acceptanceSlot: 'P2/gpu-supplement-series' });
  roundReadout.push(`- 串行终态在 \`${publicPath}\`。只收录与两张卡现场回执一致的最终结构化状态和累计 CU 差额。`, '');
  const notice = id => {
    const item = plan.evidence.find(row => row.id === id);
    return JSON.parse(readExplicit(repo, `.tmp/colab-phase0-qa/${item.file}`));
  };
  const starting = notice('P0/a100-metering').before;
  const ending = notice('P2/l4-recovery-metering').after;
  const roundDifference = Number((starting.balance_cu - ending.balance_cu).toFixed(8));
  assert.ok(Number.isFinite(roundDifference) && roundDifference >= 0);
  roundReadout.push(`- A100 和 L4 补测共用一次付费 OAuth，逐卡独立收尾。官方面板从 P0 起始到全部补测结束观察差额 ${roundDifference} CU，补测两卡的累计可见差额 ${excerpt.observed_cumulative_cu} CU。`, '');
}

for (const name of stable) include('worktree', 'stable', `spikes/colab-phase0/${name}`, publishedSource('stable', name));
for (const [directory, names] of Object.entries(sources)) {
  const folder = `colab-phase0-${directory}`;
  const scope = { 'reuse-authoring': 'candidate', qa: 'qa-source', 'comfy-native': 'local-source' }[directory] ?? 'history';
  const bucket = scope === 'history' ? `history/${folder}` : scope;
  for (const name of names.split(/\s+/)) {
    include('main', scope, `.tmp/${folder}/${name}`, publishedSource(bucket, name));
  }
}

const counts = {};
if (supplementRecorded) {
  const candidateInventory = index.find(row => row.scope === 'candidate' && row.sourcePath.endsWith('/gpu_inventory.py'));
  assert.equal(candidateInventory?.sourceSha256, supplementInventoryDigest);
}
for (const entry of index) counts[entry.scope] = (counts[entry.scope] ?? 0) + 1;
const supplementToolCount = supplementRecorded ? Object.keys(verifiedSupplementSources).length : 0;
const roundToolCount = Object.values(roundTools).reduce((n, [, names]) => n + names.length,
  verifiedHistoryScripts.length + supplementToolCount);
if (index.length !== 132 + plan.evidence.length + roundToolCount + Number(hasSupplementSummary)
    || new Set(index.map(e => `${e.origin}/${e.sourcePath}`)).size !== index.length) {
  throw new Error('Unexpected source inventory');
}
const sourceInventory = { schemaVersion: 1, sourceCount: index.length,
  sourceDirectoryCount: Object.keys(sources).length + 2 + Object.keys(roundTools).length + Number(supplementRecorded),
  uniqueSourceExports: published.size, counts, entries: index };
published.set(`${prefix}/manifest.json`, `${JSON.stringify(sourceInventory, null, 2)}\n`);
const sourceLines = ['# 来源索引', '', '以下路径可通过 MCP `read_file` 直接读取。重复原件按原始字节摘要合并。', ''];
for (const entry of index) {
  const note = entry.sameBytesAs ? '（同字节副本）' : entry.sourceVersion ? `（${entry.finding}）` : '';
  sourceLines.push(`- \`${entry.origin}/${entry.sourcePath}\` → \`${entry.publicPath}\`${note}`);
}
published.set(`${prefix}/SOURCES.md`, `${sourceLines.join('\n')}\n`);
const template = readFileSync(new URL('./overview.md', localTool), 'utf8');
published.set(`${prefix}/README.md`, template.replace('{{COUNT}}', String(index.length))
  .replace('{{UNIQUE}}', String(sourceInventory.uniqueSourceExports)).replace('{{ALIASES}}', String(index.length - sourceInventory.uniqueSourceExports)));
published.set(`${prefix}/tooling/build-review.mjs`, readFileSync(localTool, 'utf8'));
published.set(`${prefix}/tooling/overview.md`, template);
published.set(`${prefix}/tooling/validate-round.mjs`, readFileSync(new URL('./validate-round.mjs', localTool), 'utf8'));
published.set(`${prefix}/tooling/acceptance-round.json`, `${JSON.stringify(plan, null, 2)}\n`);
published.set(`${prefix}/ACCEPTANCE.md`, `${roundReadout.join('\n')}\n`);

const snapshot = { version: 1, createdAt: 'offline', revision: 'review-validation', files: [] };
for (const [path, content] of published) {
  if (!allowedFile(path) || redact(content).content !== content) throw new Error(`Reader mismatch: ${path}`);
  if ([...content.matchAll(hexDigest)].some(match => protectedReceiptDigests.has(match[0].toLowerCase()))) {
    throw new Error(`Protected receipt digest remained: ${path}`);
  }
  snapshot.files.push({ path, content, sha256: digest(content) });
}
validateSnapshot(snapshot);
const listResult = callTool(snapshot, 'list_files', { prefix, limit: 200 });
if (listResult.total !== published.size) throw new Error('Unexpected MCP list coverage');
for (const item of listResult.files) {
  let nextLine = 1;
  const recovered = [];
  do {
    const result = callTool(snapshot, 'read_file', { path: item.path, startLine: nextLine, limit: 200 });
    if (!result.lines.length || result.lines[0].line !== nextLine || result.sha256 !== item.sha256) {
      throw new Error(`Cannot read ${item.path}`);
    }
    recovered.push(...result.lines.map(line => line.text));
    nextLine = result.nextLine;
  } while (nextLine !== null);
  if (recovered.join('\n') !== published.get(item.path)) throw new Error(`Line readback differs: ${item.path}`);
}

mkdirSync(output, { recursive: false });
for (const [path, content] of published) {
  const target = join(output, path.slice(prefix.length + 1));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, { encoding: 'utf8', flag: 'wx' });
}
const redactSummary = {};
for (const entry of index.filter(item => !item.sameBytesAs)) {
  for (const [kind, count] of Object.entries(entry.privacyReplacements)) redactSummary[kind] = (redactSummary[kind] ?? 0) + count;
  if (entry.readerRedactedLines) redactSummary.mcp_sensitive_line = (redactSummary.mcp_sensitive_line ?? 0) + entry.readerRedactedLines;
}
console.log(JSON.stringify({ sourceCount: index.length, files: published.size, uniqueSourceExports: sourceInventory.uniqueSourceExports,
  duplicateOrigins: index.length - sourceInventory.uniqueSourceExports, counts, redactSummary, rootEntries: readdirSync(output).length }));

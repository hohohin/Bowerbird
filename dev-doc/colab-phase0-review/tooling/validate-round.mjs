import assert from 'node:assert/strict';

const SLOT_KINDS = {
  'P0/a100': 'gpu', 'P0/a100-history': 'history-read', 'P0/a100-third': 'gpu-supplement', 'P0/l4': 'gpu',
  'P1/free': 'external-free', 'P1/paid-control': 'external-paid-control',
  'P2/cpu': 'long', 'P2/l4': 'gpu', 'P2/l4-recovery': 'gpu-supplement',
};
const SOURCE_FILES = {
  gpu: /^live-[a-f0-9]{32}\.ndjson$/, long: /^live-[a-f0-9]{32}\.ndjson$/,
  'gpu-supplement': /^live-[a-f0-9]{32}\.ndjson$/,
  'external-free': /^external-[a-f0-9]{32}\.ndjson$/, 'external-paid-control': /^external-[a-f0-9]{32}\.ndjson$/,
  'history-read': /^a100-history\.ndjson$/,
  metering: /^usage-[a-f0-9]{32}\.json$/,
};

export function validatePlan(plan) {
  assert.deepEqual(Object.keys(plan).sort(), ['evidence', 'pending', 'schemaVersion']);
  assert.equal(plan.schemaVersion, 1);
  assert.ok(Array.isArray(plan.evidence) && Array.isArray(plan.pending));
  const slots = new Map();
  const files = new Set();
  for (const entry of plan.evidence) {
    assert.deepEqual(Object.keys(entry).sort(), ['expect', 'file', 'id', 'kind']);
    const paired = entry.kind === 'metering' && entry.id.endsWith('-metering');
    const slot = paired ? entry.id.slice(0, -9) : entry.id;
    assert.ok(Object.hasOwn(SLOT_KINDS, slot)
      && (paired ? ['gpu', 'gpu-supplement', 'long'].includes(SLOT_KINDS[slot]) : SLOT_KINDS[slot] === entry.kind));
    assert.ok(SOURCE_FILES[entry.kind].test(entry.file) && /^[a-z_]+$/.test(entry.expect));
    assert.ok(!slots.has(entry.id) && !files.has(entry.file));
    slots.set(entry.id, entry);
    files.add(entry.file);
  }
  for (const id of plan.pending) {
    assert.ok(Object.hasOwn(SLOT_KINDS, id) && !slots.has(id));
    slots.set(id, null);
  }
  for (const id of Object.keys(SLOT_KINDS)) assert.ok(slots.has(id));
  for (const entry of plan.evidence.filter(row => row.kind === 'metering')) {
    const parent = slots.get(entry.id.slice(0, -9));
    assert.ok(parent && parent.file.split('-')[1].split('.')[0] === entry.file.split('-')[1].split('.')[0]);
  }
  return plan;
}

const one = (rows, stage) => {
  const matches = rows.filter(row => row?.stage === stage);
  return matches.length === 1 ? matches[0] : undefined;
};
const exact404 = row => row?.ok === true && row.http_status === 404;

function external(rows, free) {
  const final = rows.at(-1);
  assert.equal(rows.length, 9);
  assert.equal(final?.stage, 'external_inspect_final');
  assert.equal(final.oauth_ok, true);
  assert.equal(final.requests_recorded, 6);
  assert.equal(final.http_complete, true);
  assert.equal(final.tier_conflict, false);
  assert.equal(final.tier_free, free);
  assert.equal(final.ok, free);
  for (const header of [true, false]) {
    const replies = rows.filter(row => row.quota_header === header);
    assert.equal(replies.length, 3);
    for (const stage of ['subscription', 'specs', 'runtimes']) {
      const reply = one(replies, stage);
      assert.ok(reply?.ok === true && reply.http_status === 200);
      if (stage === 'subscription') assert.equal(reply.tier_free, free);
    }
  }
  return free ? 'free_read_matrix_verified' : 'paid_account_control';
}

function gpu(entry, rows) {
  const start = one(rows, 'gpu_inventory_start');
  const ending = rows.at(-1);
  const card = entry.id.startsWith('P0/a100') ? 'A100' : 'L4';
  assert.equal(start?.gpu, card);
  assert.equal(start.run_id?.replaceAll('-', ''), entry.file.slice(5, 37));
  assert.ok(ending?.stage === 'gpu_live_final' && ending.evidence_writable === true);
  const result = one(rows, 'gpu_inventory_final');
  const bill = one(rows, 'gpu_usage_delta');
  const settled = rows.find(row => row.stage === 'usage_checkpoint' && row.checkpoint === 'after');
  const idle = settled?.active_sessions === 0 && settled.cu_per_hour === 0;
  const firstAbsence = one(rows, 'gpu_create_rejected_readback');
  const lastAbsence = one(rows, 'gpu_create_final_readback');
  if (result?.allocation_absent === true && bill?.ok === true && idle
      && exact404(firstAbsence) && exact404(lastAbsence)
      && rows.indexOf(firstAbsence) < rows.indexOf(settled) && rows.indexOf(settled) < rows.indexOf(lastAbsence)) {
    return 'no_allocation_confirmed';
  }
  const readback = one(rows, 'delete_readback');
  const released = result?.released === true && exact404(readback);
  const hardware = one(rows, 'gpu_inventory');
  const identity = new RegExp(`^(?:NVIDIA )?${card}(?:[ -]|$)`);
  if (ending.ok === true && released && idle && rows.indexOf(readback) < rows.indexOf(settled)
      && bill?.ok === true && hardware?.ok === true
      && identity.test(hardware.gpu_model) && Number.isInteger(hardware.gpu_memory_mib) && hardware.gpu_memory_mib > 0) {
    return 'hardware_verified_and_released';
  }
  if (released) return 'released_inventory_incomplete';
  if (one(rows, 'gpu_inventory_unavailable')?.allocation_attempted === false) return 'ineligible_no_allocation_attempted';
  return 'terminal_unverified';
}

function gpuSupplement(entry, rows) {
  const expected = entry.id.startsWith('P0/a100') ? 'A100' : 'L4';
  const start = one(rows, 'gpu_live_start');
  const card = one(rows, 'gpu_supplement_card');
  const final = one(rows, 'gpu_supplement_card_final');
  const end = rows.at(-1);
  assert.equal(start?.gpu, expected);
  assert.ok(end?.stage === 'gpu_live_final' && end.evidence_writable === true);
  if (!(card?.gpu === expected && card.shape === 'standard' && card.same_oauth_access === true
        && final?.gpu === expected && final.settled === true && end.ok === true)) return 'terminal_unverified';
  const after = rows.find(row => row.stage === 'usage_checkpoint' && row.checkpoint === 'after');
  if (!(after?.active_sessions === 0 && after.cu_per_hour === 0)) return 'terminal_unverified';
  if (final.allocated === false) {
    const info = one(rows, 'gpu_supplement_error_info');
    const supplementalFirst = one(rows, 'gpu_supplement_rejected_readback');
    const inventoryFirst = one(rows, 'gpu_create_rejected_readback');
    const first = supplementalFirst ?? inventoryFirst;
    const last = supplementalFirst ? one(rows, 'gpu_supplement_final_readback') : one(rows, 'gpu_create_final_readback');
    const classified = (info?.source === 'operation' && info?.http_status === 200 && info.grpc_code === 9)
      || (inventoryFirst?.create_http_status >= 400 && inventoryFirst.create_http_status < 500
        && one(rows, 'gpu_inventory_final')?.allocation_absent === true);
    if (classified && exact404(first) && exact404(last)
        && rows.indexOf(first) < rows.indexOf(after) && rows.indexOf(after) < rows.indexOf(last)
        && rows.indexOf(last) < rows.indexOf(final)) {
      if (info?.source === 'operation' && info.grpc_code === 9 && Array.isArray(info.reasons)
          && info.reasons.includes('NO_RUNTIMES')) return 'no_allocation_confirmed_no_runtimes';
      return 'no_allocation_confirmed';
    }
    return 'terminal_unverified';
  }
  const hardware = one(rows, 'gpu_inventory');
  const release = one(rows, 'delete_readback');
  if (final.allocated === true && exact404(release) && rows.indexOf(release) < rows.indexOf(after)
      && one(rows, 'gpu_usage_delta')?.ok === true && one(rows, 'gpu_inventory_final')?.released === true
      && hardware?.ok === true && new RegExp(`^(?:NVIDIA )?${expected}(?:[ -]|$)`).test(hardware.gpu_model)
      && Number.isInteger(hardware.gpu_memory_mib) && hardware.gpu_memory_mib > 0) {
    return 'hardware_verified_and_released';
  }
  return exact404(release) ? 'released_inventory_incomplete' : 'terminal_unverified';
}

function long(rows) {
  const end = rows.at(-1);
  assert.equal(end?.stage, 'live_final');
  const release = end.cpu_cleanup === 'released' && exact404(one(rows, 'delete_readback'));
  const summary = one(rows, 'combined_expiry_summary');
  const result = one(rows, 'inflight_result');
  const submit = one(rows, 'inflight_submit_once');
  const before = one(rows, 'inflight_poll_before');
  const after = one(rows, 'inflight_poll_after');
  const continuous = submit?.ok === true && before?.ok === true && after?.ok === true
    && typeof result?.prompt_id === 'string' && [submit, before, after].every(row => row.prompt_id === result.prompt_id);
  if (release && continuous && summary?.in_flight_verified === true && summary.proxy_expiry_verified === true
      && result?.ok === true && result.digest_verified === true && result.same_original_job === true
      && result.submit_requests === 1 && result.units_before > 0 && result.units_after > 0
      && result.started_offset_seconds < 0 && result.finished_offset_seconds > 0
      && /^[a-f0-9]{64}$/.test(result.digest)) {
    const status = (stage, expected) => {
      const row = one(rows, stage);
      return row?.ok === true && row.http_status === expected;
    };
    const renewed = one(rows, 'proxy_proactive_refresh');
    if (end.ok === true && summary.ui_metering_complete === true && summary.oauth_expiry_verified === true
        && status('oauth_access_old_before', 200) && status('oauth_access_old_after', 401)
        && status('oauth_refresh', 200) && status('oauth_access_new_after', 200)
        && status('proxy_old_after_expiry', 404) && renewed?.ok === true && renewed.renewed_before_boundary === true
        && renewed.crossed_original_expiry === true && renewed.same_original_runtime === true) {
      return 'dual_expiry_in_flight_verified_and_released';
    }
    return end.ok ? 'in_flight_verified_and_released' : 'in_flight_verified_release_confirmed_other_gate_incomplete';
  }
  if (release) return 'released_in_flight_incomplete';
  if (end.cpu_attempted === false || summary?.provider_create_possible === false) return 'cpu_not_allocated';
  return 'terminal_unverified';
}

function metering(entry, document) {
  const allowed = new Set(['before', 'active', 'mid', 'after']);
  assert.ok(document.before && Object.keys(document).every(key => allowed.has(key)));
  for (const row of Object.values(document)) {
    assert.ok(row?.source === 'google_colab_resources' && Number.isFinite(row.balance_cu) && row.balance_cu >= 0
      && Number.isFinite(row.cu_per_hour) && row.cu_per_hour >= 0
      && Number.isInteger(row.active_sessions) && row.active_sessions >= 0 && Number.isFinite(Date.parse(row.captured_at)));
  }
  assert.equal(document.before.active_sessions, 0);
  if (document.after?.active_sessions === 0 && document.after.cu_per_hour === 0
      && Date.parse(document.after.captured_at) > Date.parse(document.before.captured_at)
      && document.after.balance_cu <= document.before.balance_cu) {
    if (entry.id === 'P2/cpu-metering' && document.before.cu_per_hour === 0
        && document.active?.active_sessions === 1 && document.mid?.active_sessions === 1
        && Date.parse(document.before.captured_at) < Date.parse(document.active.captured_at)
        && Date.parse(document.active.captured_at) < Date.parse(document.mid.captured_at)
        && Date.parse(document.mid.captured_at) < Date.parse(document.after.captured_at)) {
      return 'four_checkpoints_with_idle_after';
    }
    return 'idle_after_recorded';
  }
  return Object.keys(document).length === 1 ? 'before_only' : 'metering_incomplete';
}

function operationHistory(rows) {
  const auth = one(rows, 'oauth_exchange');
  assert.ok(auth?.ok === true && auth.http_status === 200);
  const pages = rows.filter(row => row.stage === 'operation_list');
  assert.ok(pages.length > 0 && pages.length <= 5
    && pages.every((page, index) => page.page === index + 1 && page.http_status === 200 && page.code === undefined));
  const results = rows.filter(row => row.stage === 'operation_target');
  assert.deepEqual(results.map(item => item.target), [1, 2]);
  assert.ok(results.every(row => row.scan_complete === true && row.matched === false && row.ambiguous === false));
  assert.deepEqual(rows.slice(-2), results);
  return 'operation_history_not_attributable';
}

export function validateRoundEvidence(entry, document, completeText) {
  const outcome = entry.kind === 'metering' ? metering(entry, document)
    : entry.kind === 'gpu' ? gpu(entry, document)
      : entry.kind === 'gpu-supplement' ? gpuSupplement(entry, document)
        : entry.kind === 'long' ? long(document)
          : entry.kind === 'history-read' ? operationHistory(document) : external(document, entry.kind === 'external-free');
  assert.ok((entry.kind === 'metering' || completeText.endsWith('\n')) && outcome === entry.expect,
    `Receipt outcome did not match the plan: ${entry.id}`);
  return outcome;
}

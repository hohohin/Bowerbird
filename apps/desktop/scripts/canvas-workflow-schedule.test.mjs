import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

await mkdir('.tmp/workflow-schedule', { recursive: true });
const server = await createServer({ configFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } }, cacheDir: '.tmp/workflow-schedule/vite', optimizeDeps: { entries: ['scripts/fixtures/canvas-reference/preview.html'] }, server: { host: '127.0.0.1', port: 1697, strictPort: true, hmr: false, watch: null } });
await server.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
page.setDefaultNavigationTimeout(60000);
try {
  await page.goto('http://127.0.0.1:1697/scripts/fixtures/canvas-reference/preview.html');
  await page.locator('[data-canvas-node-id="old"]').waitFor();
  const result = await page.evaluate(async () => {
    const { CanvasWorkflowController, canvasWorkflowController } = await import('/src/lib/canvasWorkflowRuntime.ts');
    const { newWorkflowNode } = await import('/src/lib/canvasWorkflow.ts');
    const { cloneCanvasClipboard } = await import('/src/lib/canvasClipboard.ts');
    const { api } = await import('/src/lib/api.ts');
    const check = (value, message) => { if (!value) throw new Error(message); };
    const until = async predicate => { for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error('workflow did not settle'); };
    const originalNow = Date.now;
    let now = Date.now() + 3600000;
    Date.now = () => now;
    window.store.setState({ cloudAuth: { logged_in: true, user_id: 'tester' }, cloudEntitlement: { user_id: 'tester', tier: 'pro', offline_state: 'fresh', is_test_account: true, balances: { daily: 0, sub: 0, topup: 0 }, policy: { can_use_cloud: true, can_use_byo: true }, generation_services: [] } });
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const video = { id: 'timer-video', name: '合成视频', store_path: '/synthetic-timer.mp4', ext: 'mp4', width: 672, height: 1216, duration: 8 };
    let calls = 0, deny = false, failSave = false;
    const snapshots = [];
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'canvas_workflow_authorize' && deny) throw new Error('工作流运行需要 Pro');
      if (command === 'canvas_workflow_save') {
        if (failSave) throw new Error('模拟保存失败');
        snapshots.push(structuredClone(args.document));
      }
      if (command === 'comfy_video_environment') return { phase: 'ready', endpoint: 'http://127.0.0.1:8000', message: '合成环境' };
      if (command === 'comfy_video') { if (args.action === 'start') calls++; return { status: 'done', asset: video }; }
      if (command === 'get_assets_by_ids') return [...await invoke(command, args), ...(args.assetIds.includes(video.id) ? [video] : [])];
      return invoke(command, args);
    };
    const controllers = [];
    const make = async (project, delta = 60000) => {
      const c = project === 'p' ? canvasWorkflowController(project) : new CanvasWorkflowController(project);
      controllers.push(c); await c.load();
      const trigger = { ...newWorkflowNode('trigger', 110, 140, 'codex'), id: 'timer', triggerCount: 3,
        triggerSchedule: { id: crypto.randomUUID(), at: now + delta, status: 'armed' } };
      const child = { ...newWorkflowNode('comfy-video', 520, 140, 'codex'), id: 'child', prompt: '合成测试', inputs: { 'first-frame': [{ assetId: 'existing' }], signal: [{ nodeId: 'timer', portId: 'signal' }] } };
      await c.edit([trigger, child]); return c;
    };
    try {
      const c = await make('timed');
      await c.triggerScheduler.checkScheduledTriggers(); check(calls === 0 && c.document.run === null, 'future appointment must not run early');
      const before = structuredClone(c.document.nodes);
      now += 60000;
      await Promise.all([c.triggerScheduler.checkScheduledTriggers(), c.triggerScheduler.checkScheduledTriggers(), c.triggerScheduler.checkScheduledTriggers()]);
      await until(() => c.document.run?.status === 'done');
      check(calls === 1 && c.document.nodes[0].triggerSchedule.status === 'fired', 'one due event starts exactly one downstream request');
      check(c.document.nodes[0].triggerCount === 3, 'timer does not consume completion-loop quota');
      const checkpoint = snapshots.find(doc => doc.run?.scheduleId === before[0].triggerSchedule.id);
      check(checkpoint?.nodes[0].triggerSchedule.status === 'fired' && checkpoint.run.steps.child.status === 'pending', 'run and appointment are durable before provider submission');
      await c.edit(before); await c.triggerScheduler.checkScheduledTriggers(); check(calls === 1 && c.document.nodes[0].triggerSchedule.status === 'fired', 'undo does not rearm a consumed appointment');
      const reloaded = new CanvasWorkflowController('timed'); controllers.push(reloaded); await reloaded.load(); await reloaded.triggerScheduler.checkScheduledTriggers();
      check(calls === 1, 'restored consumed appointment does not submit again');

      const cancelled = await make('cancelled');
      await cancelled.edit(cancelled.document.nodes.map(node => ({ ...node, triggerSchedule: undefined })));
      now += 60000; await cancelled.triggerScheduler.checkScheduledTriggers(); check(calls === 1, 'cancelled appointment never runs');
      const deleted = await make('deleted'); await deleted.edit([]); now += 60000; await deleted.triggerScheduler.checkScheduledTriggers(); check(calls === 1, 'deleted trigger never runs');

      const cold = await make('cold'); cold.setTriggerTimersEnabled(false);
      const coldDoc = structuredClone(cold.document); coldDoc.nodes[0].triggerSchedule.at = originalNow() - 3600000;
      await api.canvasWorkflowSave('cold', cold.revision, coldDoc);
      const restarted = new CanvasWorkflowController('cold'); controllers.push(restarted); await restarted.load(); await restarted.triggerScheduler.checkScheduledTriggers();
      check(calls === 1 && restarted.document.nodes[0].triggerSchedule.status === 'missed', 'closed-app deadline is marked missed, not replayed');

      const future = await make('future'); future.setTriggerTimersEnabled(false);
      const restored = new CanvasWorkflowController('future'); controllers.push(restored); await restored.load(); now += 60000;
      await restored.triggerScheduler.checkScheduledTriggers(); await until(() => restored.document.run?.status === 'done'); check(calls === 2, 'future persisted appointment survives reload');

      const locked = await make('locked');
      const busy = { id: 'busy', startId: 'child', threadId: 'busy-thread', order: ['child'], status: 'waiting', lockedNodeIds: ['child'], writeNodeIds: ['child'], steps: { child: { status: 'waiting' } } };
      await locked.save({ ...locked.document, runs: [busy], run: busy }); now += 60000;
      await locked.triggerScheduler.checkScheduledTriggers(); check(calls === 2 && locked.document.nodes[0].triggerSchedule.status === 'armed', 'conflicting flow leaves schedule pending');
      await locked.stop('busy'); await locked.triggerScheduler.checkScheduledTriggers(); await until(() => locked.document.run?.status === 'done'); check(calls === 3, 'pending schedule starts after lock released');

      const invalid = await make('invalid'); deny = true; now += 60000;
      await invalid.triggerScheduler.checkScheduledTriggers(); deny = false; await invalid.triggerScheduler.checkScheduledTriggers();
      check(calls === 3 && invalid.document.nodes[0].triggerSchedule.status === 'failed', 'authorization failure does not retry automatically');
      const badReload = new CanvasWorkflowController('invalid'); controllers.push(badReload); await badReload.load(); await badReload.triggerScheduler.checkScheduledTriggers(); check(calls === 3, 'failed appointment stays stopped after reload');

      const unsaved = await make('unsaved'); failSave = true; now += 60000; await unsaved.triggerScheduler.checkScheduledTriggers(); failSave = false;
      check(calls === 3 && unsaved.error, 'failed checkpoint never submits provider request');

      const copy = await make('copy');
      const clipboard = { schema_version: 1, projectId: 'copy', nodes: [], groups: [], items: [], workflow: copy.document.nodes, selection: ['timer', 'child'] };
      check(cloneCanvasClipboard(clipboard, 'p', 0, 0).workflow.every(node => !node.triggerSchedule), 'copy is not automatically armed');
      copy.setTriggerTimersEnabled(false);

      const background = await make('background'); background.setTriggerTimersEnabled(false);
      const archived = await make('archived'); archived.setTriggerTimersEnabled(false);
      const removed = await make('removed'); removed.setTriggerTimersEnabled(false);
      const { WorkflowScheduleCoordinator } = await import('/src/components/WorkflowScheduleCoordinator.tsx');
      const { default: React } = await import('/.tmp/workflow-schedule/vite/deps/react.js');
      const { default: { createRoot } } = await import('/.tmp/workflow-schedule/vite/deps/react-dom_client.js');
      const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
      const projects = window.store.getState().projects;
      const backgroundProject = { id: 'background', name: 'original', archived_at: null };
      const removedProject = { id: 'removed', archived_at: null };
      const archivedProject = { id: 'archived', archived_at: 1 };
      const emptyProject = { id: 'empty-schedule', archived_at: null };
      const pendingProject = { id: 'pending-schedule', archived_at: null };
      const observer = canvasWorkflowController('background');
      const removedObserver = canvasWorkflowController('removed');
      const pendingObserver = canvasWorkflowController(pendingProject.id);
      controllers.push(observer, removedObserver, pendingObserver);
      const timerChanges = [];
      const setTimers = observer.setTriggerTimersEnabled.bind(observer);
      observer.setTriggerTimersEnabled = enabled => { timerChanges.push(enabled); setTimers(enabled); };
      const requests = new Map();
      const workflowGet = api.canvasWorkflowGet;
      let resolvePending;
      api.canvasWorkflowGet = async projectId => {
        requests.set(projectId, (requests.get(projectId) ?? 0) + 1);
        if (projectId === pendingProject.id && requests.get(projectId) === 1) {
          return new Promise(resolve => { resolvePending = resolve; });
        }
        return workflowGet(projectId);
      };
      window.store.setState({ projects: [...projects, backgroundProject, removedProject, archivedProject, emptyProject, pendingProject] });
      root.render(React.createElement(WorkflowScheduleCoordinator));
      await until(() => observer.ready && removedObserver.ready && resolvePending && requests.has(emptyProject.id));
      // Reorder and rename while the first probe for another project is unfinished.
      const renamedProject = { ...backgroundProject, name: 'renamed' };
      window.store.setState({ projects: [emptyProject, pendingProject, archivedProject, removedProject, renamedProject, ...projects] });
      const settleEffects = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await settleEffects();
      check(requests.get(emptyProject.id) === 1 && requests.get(pendingProject.id) === 1 && timerChanges.join() === 'true',
        'metadata and order changes keep existing timers and probes in place');
      window.store.setState({ projects: [...projects, renamedProject, archivedProject, emptyProject, { ...pendingProject, archived_at: 1 }] });
      await until(() => !removedObserver.triggerScheduler.enabled && !pendingObserver.triggerScheduler.enabled);
      const addedProject = { id: 'added-schedule', archived_at: null };
      window.store.setState({ projects: [...projects, renamedProject, archivedProject, emptyProject, pendingProject, addedProject] });
      await until(() => requests.get(pendingProject.id) === 2 && requests.get(addedProject.id) === 1);
      resolvePending({ revision: background.revision, document: background.document });
      await settleEffects();
      check(requests.get(pendingProject.id) === 2 && !pendingObserver.ready && pendingObserver.triggerScheduler.enabled,
        'an archived probe cannot load the project after it becomes active again');
      check(!requests.has(archivedProject.id) && requests.get(emptyProject.id) === 1 && timerChanges.join() === 'true',
        'adding, removing and archiving other projects is a delta');
      now += 60000;
      document.dispatchEvent(new Event('visibilitychange'));
      // Exercise the real timeout with the canvas still displaying project p.
      await until(() => observer.document.run?.status === 'done');
      check(calls === 4 && !canvasWorkflowController('archived').ready && removedObserver.document.run === null,
        `background project restores and fires, archived and removed projects do not: ${JSON.stringify({ calls, archived: canvasWorkflowController('archived').ready, removed: removedObserver.document.run })}`);
      // Use the real event listener and project controller, with a synthetic native claim and provider.
      const bridge = window.__TAURI_INTERNALS__.invoke;
      const receipts = new Map(), claimed = new Set();
      window.__TAURI_INTERNALS__.invoke = async (command, args) => {
        if (command === 'local_chat_claim_card_run') {
          if (claimed.has(args.actionId)) return null;
          claimed.add(args.actionId);
          return ['background', 'child'];
        }
        if (command === 'plugin:event|emit' && args.event.startsWith('local-chat://run-result-')) receipts.set(args.event, args.payload);
        return bridge(command, args);
      };
      const startCard = action => bridge('plugin:event|emit', { event: 'local-chat://start-card', payload: action });
      await Promise.all([startCard('accepted'), startCard('accepted')]);
      await until(() => receipts.get('local-chat://run-result-accepted') === true && observer.document.run.status === 'done');
      check(calls === 5, 'a replayed Agent request submits the target exactly once');
      deny = true;
      await startCard('denied');
      await until(() => receipts.get('local-chat://run-result-denied') === false);
      check(calls === 5, 'failed authorization is reported without submitting');
      deny = false;
      window.__TAURI_INTERNALS__.invoke = bridge;
      root.unmount(); host.remove(); window.store.setState({ projects });
      api.canvasWorkflowGet = workflowGet;
      observer.setTriggerTimersEnabled = setTimers;
      check(timerChanges.join() === 'true,false' && !pendingObserver.triggerScheduler.enabled, 'unmount disables remaining active registrations');

      const ui = await make('p');
      Date.now = originalNow;
      ui.setTriggerTimersEnabled(false);
      await ui.edit(ui.document.nodes.map(node => ({ ...node, triggerSchedule: undefined })));
      window.scheduleController = ui;
      return { calls, checkpoint: !!checkpoint };
    } finally { Date.now = originalNow; controllers.forEach(c => c.setTriggerTimersEnabled(false)); }
  });
  assert.deepEqual(result, { calls: 5, checkpoint: true });
  const dailyResult = await page.evaluate(async () => {
    const { CanvasWorkflowController } = await import('/src/lib/canvasWorkflowRuntime.ts');
    const { newWorkflowNode } = await import('/src/lib/canvasWorkflow.ts');
    const { nextDailyTrigger } = await import('/src/lib/workflowTriggerSchedule.ts');
    const { api } = await import('/src/lib/api.ts');
    const check = (value, message) => { if (!value) throw new Error(message); };
    const until = async predicate => { for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error('daily workflow did not settle'); };
    const originalNow = Date.now, invoke = window.__TAURI_INTERNALS__.invoke;
    let now = new Date(2030, 0, 1, 20, 59).getTime(), calls = 0, deny = false;
    Date.now = () => now;
    const checkpoints = [];
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'canvas_workflow_authorize' && deny) throw new Error('工作流运行需要 Pro');
      if (command === 'comfy_video' && args.action === 'start') calls++;
      if (command === 'canvas_workflow_save') {
        // Match the native atomic-claim contract, including recovery of missed daily dates.
        const previous = JSON.parse(sessionStorage.getItem(`workflow-${args.projectId}`) || '{"document":{"nodes":[],"runs":[]}}').document;
        const oldRuns = previous.runs ?? (previous.run ? [previous.run] : []);
        for (const run of args.document.runs ?? (args.document.run ? [args.document.run] : [])) {
          if (!run.scheduleId || !['running', 'waiting'].includes(run.status) || oldRuns.some(old => old.id === run.id)) continue;
          const before = previous.nodes.find(node => node.id === run.startId)?.triggerSchedule;
          const after = args.document.nodes.find(node => node.id === run.startId)?.triggerSchedule;
          check(before?.dailyAt && run.scheduleId === `${before.id}@${before.at}` && after.id === before.id && after.dailyAt === before.dailyAt && after.status === 'armed' && after.at > before.at,
            'daily occurrence must be claimed from the persisted appointment and advanced atomically');
        }
        checkpoints.push(structuredClone(args.document));
      }
      return invoke(command, args);
    };
    const controllers = [];
    const make = async project => {
      const c = new CanvasWorkflowController(project); controllers.push(c); await c.load();
      const trigger = { ...newWorkflowNode('trigger', 0, 0, 'codex'), id: 'daily', triggerSchedule: { id: crypto.randomUUID(), dailyAt: '21:00', at: nextDailyTrigger('21:00', now), status: 'armed' } };
      const child = { ...newWorkflowNode('comfy-video', 500, 0, 'codex'), id: 'child', prompt: '合成测试', inputs: { 'first-frame': [{ assetId: 'existing' }], signal: [{ nodeId: 'daily', portId: 'signal' }] } };
      await c.edit([trigger, child]); return c;
    };
    try {
      const c = await make('daily-p'); const before = structuredClone(c.document.nodes);
      await c.triggerScheduler.checkScheduledTriggers(); check(calls === 0, 'daily trigger does not run early');
      now = new Date(2030, 0, 1, 21).getTime();
      await Promise.all([c.triggerScheduler.checkScheduledTriggers(), c.triggerScheduler.checkScheduledTriggers()]);
      await until(() => c.document.run?.status === 'done');
      check(calls === 1 && c.document.nodes[0].triggerSchedule.at === new Date(2030, 0, 2, 21).getTime(), 'day one arms tomorrow at 21:00');
      await c.edit(before); await c.triggerScheduler.checkScheduledTriggers();
      check(calls === 1 && c.document.nodes[0].triggerSchedule.status === 'armed', 'undo keeps the next daily occurrence');
      c.setTriggerTimersEnabled(false);
      const restored = new CanvasWorkflowController('daily-p'); controllers.push(restored); await restored.load();
      now = new Date(2030, 0, 2, 21).getTime(); await restored.triggerScheduler.checkScheduledTriggers();
      await until(() => restored.document.run?.status === 'done' && restored.document.runs.length === 2);
      check(calls === 2 && new Set(restored.document.runs.map(run => run.scheduleId)).size === 2, 'day two runs once under a distinct occurrence identity');
      now = new Date(2030, 0, 3, 21).getTime(); deny = true; await restored.triggerScheduler.checkScheduledTriggers(); deny = false;
      await restored.triggerScheduler.checkScheduledTriggers();
      check(calls === 2 && restored.document.nodes[0].triggerSchedule.at === new Date(2030, 0, 4, 21).getTime(), 'validation failure skips today without disabling tomorrow or retrying');
      now = new Date(2030, 0, 4, 21).getTime(); await restored.triggerScheduler.checkScheduledTriggers();
      await until(() => restored.document.run?.status === 'done' && restored.document.runs.length === 3);
      check(calls === 3, 'daily schedule continues after a prior failed occurrence');
      restored.setTriggerTimersEnabled(false);

      const cold = await make('daily-cold'); cold.setTriggerTimersEnabled(false);
      const old = structuredClone(cold.document); old.nodes[0].triggerSchedule.at = originalNow() - 86400000 * 3;
      await api.canvasWorkflowSave('daily-cold', cold.revision, old);
      const restarted = new CanvasWorkflowController('daily-cold'); controllers.push(restarted); await restarted.load();
      await restarted.triggerScheduler.checkScheduledTriggers(); check(calls === 3, 'restart does not catch up missed days');
      const next = new Date(2030, 0, 5, 21).getTime();
      check(restarted.document.nodes[0].triggerSchedule.at === next && JSON.parse(sessionStorage.getItem('workflow-daily-cold')).document.nodes[0].triggerSchedule.at === next,
        'restart persists the next occurrence before claiming it');
      now = next; await restarted.triggerScheduler.checkScheduledTriggers(); await until(() => restarted.document.run?.status === 'done');
      check(calls === 4, 'restarted daily schedule fires at the next 21:00');
      check(checkpoints.some(doc => doc.run?.scheduleId && doc.run.steps.child.status === 'pending' && doc.nodes[0].triggerSchedule.status === 'armed'), 'next appointment and pending run share a checkpoint');
      return calls;
    } finally { Date.now = originalNow; window.__TAURI_INTERNALS__.invoke = invoke; controllers.forEach(c => c.setTriggerTimersEnabled(false)); }
  });
  assert.equal(dailyResult, 4);
  // The real workflow layer owns the control and durable edit, not a UI-only mock.
  const trigger = page.locator('[data-workflow-card="timer"]');
  const modes = trigger.getByRole('combobox', { name: '触发方式' });
  const selectMode = async name => {
    await modes.click();
    assert.equal(await page.getByRole('listbox', { name: '触发方式' }).getByRole('option').count(), 4);
    await page.getByRole('option', { name, exact: true }).click();
  };
  const schedule = trigger.locator('.workflow-trigger-schedule');
  const outputWire = page.locator('path[data-workflow-signal-link="child"]');
  const port = side => trigger.locator(`.workflow-port.is-${side} i`);
  const point = async locator => {
    const box = await locator.boundingBox();
    assert.ok(box);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const savedPosition = () => page.evaluate(() => {
    const { x, y } = JSON.parse(sessionStorage.getItem('workflow-p')).document.nodes.find(node => node.id === 'timer');
    return { x, y };
  });
  const assertCapsuleDrag = async capsule => {
    const box = await capsule.boundingBox();
    assert.ok(box);
    const x = box.x + box.width * 0.26, y = box.y + box.height - 4;
    assert.ok(await capsule.evaluate((shell, point) => document.elementFromPoint(point.x, point.y) === shell, { x, y }),
      'exercise the empty visible capsule, outside its controls');
    assert.equal(await capsule.evaluate(shell => getComputedStyle(shell).cursor), 'grab');
    assert.equal(await capsule.evaluate(shell => getComputedStyle(shell).touchAction), 'none');
    await page.mouse.move(5, 5);
    await page.mouse.move(x, y);
    await page.locator('#workflow-progress').waitFor();
    for (const name of ['复制卡片', '删除卡片']) {
      assert.equal(await trigger.getByRole('button', { name, exact: true }).evaluate(button => getComputedStyle(button).opacity), '1');
    }
    if ((await trigger.getAttribute('class')).includes('is-selected')) {
      await page.keyboard.down('Control');
      try { await page.mouse.click(x, y); } finally { await page.keyboard.up('Control'); }
      assert.doesNotMatch(await trigger.getAttribute('class'), /is-selected/, 'capsule Ctrl+click toggles only once');
    }
    await page.mouse.click(x, y);
    assert.match(await trigger.getAttribute('class'), /is-selected/, 'capsule click selects the trigger');
    const before = await savedPosition();
    await page.mouse.move(x, y);
    await page.mouse.down();
    assert.equal(await capsule.evaluate(shell => getComputedStyle(shell).cursor), 'grabbing');
    await page.mouse.move(x + 35, y + 25, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(({ x, y }) => {
      const node = JSON.parse(sessionStorage.getItem('workflow-p')).document.nodes.find(node => node.id === 'timer');
      return node.x > x + 5 && node.y > y + 5;
    }, before);
    const moved = await capsule.boundingBox();
    assert.ok(moved.x > box.x + 5 && moved.y > box.y + 5, 'visible capsule follows the persisted movement');
    await page.evaluate(async position => {
      const c = window.scheduleController;
      await c.edit(c.document.nodes.map(node => node.id === 'timer' ? { ...node, ...position } : node));
    }, before);
  };
  const setDownstreamConnected = connected => page.evaluate(async connected => {
    const c = window.scheduleController;
    await c.edit(c.document.nodes.map(node => node.id === 'child' ? {
      ...node, inputs: { ...node.inputs, signal: connected ? [{ nodeId: 'timer', portId: 'signal' }] : [] },
    } : node));
  }, connected);
  const connectionHint = trigger.locator('.workflow-trigger-wiring-hint');
  const assertWire = async (wire, side) => {
    const aligned = await wire.evaluate((path, side) => {
      const point = path.getPointAtLength(side === 'input' ? path.getTotalLength() : 0).matrixTransform(path.getScreenCTM());
      const button = document.querySelector(`[data-workflow-card="timer"] .workflow-port.is-${side}`);
      const rect = button.querySelector('i').getBoundingClientRect();
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      return { distance: Math.hypot(point.x - x, point.y - y), clickable: button.contains(document.elementFromPoint(x, y)), endpoint: { x: point.x, y: point.y }, icon: { x, y } };
    }, side);
    assert.ok(aligned.distance < 2, `wire and ${side} socket share a screen center: ${JSON.stringify(aligned)}`);
    assert.ok(aligned.clickable, `${side} socket center is clickable`);
  };
  const screenshot = async (name, extra = trigger) => {
    await trigger.evaluate(card => {
      const close = card.querySelector('.canvas-tactical-card-close');
      const title = getComputedStyle(card.querySelector('header strong'));
      if (getComputedStyle(close, '::before').content !== 'none') throw new Error('trigger close button still draws a tactical corner');
      if ([title.color, title.backgroundColor].some(color => color !== 'rgba(0, 0, 0, 0)')) throw new Error('drag header still paints a secondary title');
    });
    const boxes = await Promise.all([trigger.boundingBox(), extra.boundingBox(), trigger.locator('.canvas-card-name').boundingBox()]);
    const x = Math.floor(Math.min(...boxes.map(box => box.x)) - 12), y = Math.floor(Math.min(...boxes.map(box => box.y)) - 12);
    await page.screenshot({ path: `.tmp/workflow-schedule/${name}.png`, animations: 'disabled', clip: {
      x, y, width: Math.ceil(Math.max(...boxes.map(box => box.x + box.width)) - x + 12),
      height: Math.ceil(Math.max(...boxes.map(box => box.y + box.height)) - y + 12),
    } });
  };
  assert.equal(await modes.innerText(), '手动点击');
  assert.equal(await schedule.count(), 0);
  assert.equal(await trigger.getByLabel('剩余触发次数').count(), 0);
  assert.equal(await trigger.locator('.workflow-port.is-input').count(), 0);
  assert.equal(await trigger.locator('.canvas-tactical-card-shell').count(), 0);
  const compact = await trigger.boundingBox();
  const slate = trigger.locator('.workflow-trigger-slate');
  const stick = slate.locator('.slate-stick');
  const hoverSlate = async () => {
    await trigger.locator('header strong').hover();
    await page.waitForFunction(() => new DOMMatrix(getComputedStyle(document.querySelector('.slate-stick')).transform).b < -0.30);
    const [raised, title, copy, close] = await Promise.all([
      stick.boundingBox(), trigger.locator('.canvas-card-name').boundingBox(),
      trigger.getByRole('button', { name: '复制卡片', exact: true }).boundingBox(),
      trigger.getByRole('button', { name: '删除卡片', exact: true }).boundingBox(),
    ]);
    for (const button of [copy, close]) {
      assert.ok(Math.abs(button.y - title.y) < 1 && title.x + title.width < button.x, 'actions align with the name strip and clear its right edge');
      assert.ok(raised.y - (button.y + button.height) > 2, 'the raised stick clears both action buttons');
    }
  };
  assert.equal(await slate.locator('.slate-readout').innerText().then(text => text.replace(/\s/g, '')), 'TAKE00LINK01');
  await assertWire(outputWire, 'output');
  const initialPort = await point(port('output'));
  const initialBody = await slate.boundingBox();
  const initialStick = await stick.boundingBox();
  assert.ok(compact.width < 180 && compact.height < 110, 'manual control gate stays compact at the fixture 90% zoom');
  await hoverSlate();
  assert.ok((await stick.boundingBox()).y < initialStick.y, 'hover lifts the stick');
  assert.deepEqual(await point(port('output')), initialPort);
  assert.deepEqual(await slate.boundingBox(), initialBody);
  await assertWire(outputWire, 'output');
  await modes.press('Enter');
  await page.getByRole('listbox', { name: '触发方式' }).screenshot({ path: '.tmp/workflow-schedule/mode-menu.png' });
  await modes.press('Escape');
  assert.equal(await modes.getAttribute('aria-expanded'), 'false');
  assert.ok(await modes.evaluate(element => element === document.activeElement), 'closing the mode menu keeps keyboard focus');
  await screenshot('manual-dark', stick);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.ok(await stick.evaluate(element => parseFloat(getComputedStyle(element).transitionDuration) < 0.001));
  assert.equal(await slate.locator('.slate-seam-flash').evaluate(element => getComputedStyle(element).display), 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'comfy_video' && args.action === 'start') {
        await new Promise(resolve => { window.releaseSlate = resolve; });
        window.__TAURI_INTERNALS__.invoke = invoke;
      }
      return invoke(command, args);
    };
  });
  const action = trigger.getByRole('button', { name: '触发下游', exact: true });
  assert.match(await action.innerText(), /ACTION/);
  await action.click();
  await page.waitForFunction(() => typeof window.releaseSlate === 'function');
  const cut = trigger.getByRole('button', { name: '停止工作流', exact: true });
  assert.match(await cut.innerText(), /CUT/);
  assert.ok(await modes.isDisabled(), 'the trigger mode is locked while its run is active');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.slate-stick')).transform === 'matrix(1, 0, 0, 1, 0, 0)');
  assert.deepEqual(await slate.boundingBox(), initialBody);
  await assertWire(outputWire, 'output');
  await page.evaluate(() => window.releaseSlate());
  await page.waitForFunction(() => window.scheduleController.document.run?.status === 'done');
  assert.equal(await slate.locator('.slate-readout').innerText().then(text => text.replace(/\s/g, '')), 'TAKE01LINK01');
  await selectMode('上游完成');
  await trigger.getByLabel('剩余触发次数').waitFor();
  assert.equal(await trigger.getByRole('button', { name: '触发下游', exact: true }).count(), 0);
  assert.equal(await schedule.count(), 0);
  await trigger.getByText('待连接上游', { exact: true }).waitFor();
  await setDownstreamConnected(false);
  await trigger.getByText('待连接上游和下游', { exact: true }).waitFor();
  await setDownstreamConnected(true);
  await assertCapsuleDrag(trigger.locator('.workflow-trigger-fuse'));
  await screenshot('completion-dark');
  const ports = await trigger.evaluate(card => {
    const rect = card.getBoundingClientRect();
    return ['input', 'output'].map(side => {
      const button = card.querySelector(`.workflow-port.is-${side}`), icon = button.querySelector('i').getBoundingClientRect();
      const x = icon.x + icon.width / 2, y = icon.y + icon.height / 2;
      const fuse = card.querySelector('.workflow-trigger-fuse').getBoundingClientRect();
      return { offset: Math.abs(x - (side === 'input' ? rect.left : rect.right)), verticalOffset: Math.abs(y - fuse.top - fuse.height / 2), clickable: button.contains(document.elementFromPoint(x, y)) };
    });
  });
  assert.ok(ports.every(port => port.offset < 2 && port.verticalOffset < 2 && port.clickable), 'compact control gate preserves clickable sockets at both wire anchors');
  const completionCalls = await page.evaluate(async () => {
    const c = window.scheduleController, invoke = window.__TAURI_INTERNALS__.invoke;
    let calls = 0;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => { if (command === 'comfy_video' && args.action === 'start') calls++; return invoke(command, args); };
    try {
      await c.edit(c.document.nodes.map(node => node.id === 'timer' ? { ...node, triggerCount: 1, inputs: { completion: [{ nodeId: 'child', portId: 'image' }] } } : node));
      await c.start('child', true);
      for (let i = 0; i < 200 && (calls < 2 || c.document.runs.some(run => run.status === 'running')); i++) await new Promise(resolve => setTimeout(resolve, 10));
      return { calls, count: c.document.nodes[0].triggerCount };
    } finally { window.__TAURI_INTERNALS__.invoke = invoke; }
  });
  assert.deepEqual(completionCalls, { calls: 2, count: 0 }, 'upstream success triggers downstream once in completion mode');
  await trigger.locator('.workflow-trigger-fuse.is-depleted').waitFor();
  await connectionHint.waitFor({ state: 'detached' });
  await assertWire(page.locator('path[data-workflow-target="timer"]'), 'input');
  await assertWire(outputWire, 'output');
  await trigger.getByRole('button', { name: '增加触发次数' }).click();
  assert.equal(await trigger.getByRole('spinbutton').inputValue(), '1');
  await trigger.getByRole('button', { name: '减少触发次数' }).click();
  await trigger.locator('.workflow-trigger-fuse.is-depleted').waitFor();
  await selectMode('手动点击');
  const manualCalls = await page.evaluate(async () => {
    const c = window.scheduleController, invoke = window.__TAURI_INTERNALS__.invoke;
    let calls = 0;
    window.__TAURI_INTERNALS__.invoke = async (command, args) => { if (command === 'comfy_video' && args.action === 'start') calls++; return invoke(command, args); };
    try {
      await c.edit(c.document.nodes.map(node => node.id === 'timer' ? { ...node, triggerCount: 1 } : node));
      await c.start('child', true);
      return { calls, count: c.document.nodes[0].triggerCount, retained: c.document.nodes[0].inputs.completion.length };
    } finally { window.__TAURI_INTERNALS__.invoke = invoke; }
  });
  assert.deepEqual(manualCalls, { calls: 1, count: 1, retained: 1 }, 'manual mode retains completion wiring without consuming it');
  const getAppointment = () => page.evaluate(() => window.scheduleController.document.nodes.find(node => node.id === 'timer').triggerSchedule);
  const wheel = label => schedule.getByRole('button', { name: label, exact: true });
  const layer = schedule.locator('.drag-wheel-layer');
  const drag = async (field, delta, release = true) => {
    const { x, y } = await point(field);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + delta, { steps: 8 });
    if (release) await page.mouse.up();
  };
  await page.clock.setFixedTime(new Date(2030, 0, 2, 12, 10));
  await selectMode('每天定时');
  assert.equal(await schedule.locator('input[type="time"], input[type="datetime-local"]').count(), 0);
  assert.equal(await wheel('小时').innerText(), '13');
  assert.equal(await wheel('分钟').innerText(), '10');
  await assertWire(outputWire, 'output');

  await setDownstreamConnected(false);
  await trigger.getByText('待连接下游', { exact: true }).waitFor();
  await setDownstreamConnected(true);
  await connectionHint.waitFor({ state: 'detached' });
  await assertCapsuleDrag(trigger.locator('.workflow-trigger-watch'));
  await assertWire(outputWire, 'output');
  const dailyPosition = await savedPosition();
  const dailyFrame = await trigger.locator('.workflow-trigger-watch').boundingBox();
  const dailyPort = await point(port('output'));
  const hour = await point(wheel('小时'));
  await page.mouse.move(hour.x, hour.y);
  await page.mouse.down();
  await layer.waitFor();
  assert.deepEqual(await layer.locator('.drag-wheel-option').allTextContents(), ['11', '12', '13', '14', '15']);
  assert.match(await layer.locator('.drag-wheel-window').evaluate(el => getComputedStyle(el).maskImage), /linear-gradient/);
  assert.ok(Math.abs((await point(layer)).y - hour.y) < 1, 'five rows remain centered on the original field');
  const wheelGeometry = await layer.evaluate(element => {
    const { top, bottom } = element.querySelector('.drag-wheel-window').getBoundingClientRect();
    return { top, bottom, rows: [...element.querySelectorAll('.drag-wheel-option')].map(row => row.getBoundingClientRect().toJSON()) };
  });
  assert.ok(wheelGeometry.rows.every(row => row.top >= wheelGeometry.top - 0.5 && row.bottom <= wheelGeometry.bottom + 0.5
    && Math.abs(row.height * 5 - (wheelGeometry.bottom - wheelGeometry.top)) < 1), `five equal rows fit the mask: ${JSON.stringify(wheelGeometry)}`);
  assert.ok(Math.abs((await point(layer.locator('.is-current'))).y - hour.y) < 1, 'current row aligns with the original field');
  await page.mouse.move(hour.x, hour.y - 43, { steps: 8 });
  assert.deepEqual(await layer.locator('.drag-wheel-option').allTextContents(), ['13', '14', '15', '16', '17']);
  assert.notEqual(await layer.locator('.drag-wheel-strip').evaluate(el => getComputedStyle(el).transform), 'matrix(1, 0, 0, 1, 0, 0)', 'a partial row follows the pointer');
  assert.equal(await getAppointment(), undefined, 'preview does not persist during drag');
  assert.deepEqual(await trigger.locator('.workflow-trigger-watch').boundingBox(), dailyFrame);
  assert.deepEqual(await point(port('output')), dailyPort);
  await page.mouse.up();
  await layer.waitFor({ state: 'detached' });
  await schedule.getByText('待触发', { exact: true }).waitFor();
  assert.equal((await getAppointment()).dailyAt, '15:10');
  assert.equal((await getAppointment()).at, new Date(2030, 0, 2, 15, 10).getTime());

  await wheel('小时').click();
  await layer.waitFor();
  await wheel('小时').press('ArrowDown');
  assert.equal(await layer.locator('.is-current').innerText(), '14');
  await wheel('小时').press('Escape');
  await layer.waitFor({ state: 'detached' });
  assert.equal((await getAppointment()).dailyAt, '15:10');
  assert.ok(await wheel('小时').evaluate(el => el === document.activeElement));
  await wheel('小时').press('2');
  await wheel('小时').press('1');
  await wheel('小时').press('Enter');
  await schedule.locator('time[aria-label="每天 21:10"]').waitFor();
  await wheel('分钟').click();
  await layer.getByRole('button', { name: '分钟 12', exact: true }).click();
  assert.equal((await getAppointment()).dailyAt, '21:12');

  const previousDaily = await getAppointment();
  await drag(wheel('小时'), -30, false);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.mouse.up();
  await layer.waitFor({ state: 'detached' });
  assert.deepEqual(await getAppointment(), previousDaily);
  await wheel('分钟').evaluate(el => el.addEventListener('pointerdown', event => { el.dataset.pressedPointer = event.pointerId; }, { once: true }));
  await drag(wheel('分钟'), 45, false);
  await wheel('分钟').evaluate(el => el.dispatchEvent(new PointerEvent('pointercancel', { pointerId: Number(el.dataset.pressedPointer), bubbles: true })));
  await page.mouse.up();
  await layer.waitFor({ state: 'detached' });
  assert.deepEqual(await getAppointment(), previousDaily);
  await wheel('分钟').hover();
  await page.mouse.wheel(0, 60);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await getAppointment(), previousDaily, 'scrolling over the time leaves the schedule unchanged');

  await schedule.getByRole('switch', { name: '取消定时' }).click();
  await schedule.getByText('已关闭', { exact: true }).waitFor();
  assert.equal(await getAppointment(), undefined);
  await schedule.getByRole('switch', { name: '开启定时' }).click();
  await schedule.getByText('待触发', { exact: true }).waitFor();
  assert.equal((await getAppointment()).dailyAt, '21:12');
  assert.deepEqual(await savedPosition(), dailyPosition, 'wheels and switches do not start a card drag');
  const zoomTo = async zoom => {
    const current = await trigger.evaluate(card => card.getBoundingClientRect().width / card.offsetWidth);
    await wheel('小时').hover();
    await page.keyboard.down('Control');
    try { await page.mouse.wheel(0, Math.log(current / zoom) / 0.0015); }
    finally { await page.keyboard.up('Control'); }
    await page.waitForFunction(target => {
      const card = document.querySelector('[data-workflow-card="timer"]');
      return Math.abs(card.getBoundingClientRect().width / card.offsetWidth - target) < 0.01;
    }, zoom);
  };
  await zoomTo(0.5);
  await drag(wheel('分钟'), -20);
  assert.equal((await getAppointment()).dailyAt, '21:13');
  await assertWire(outputWire, 'output');
  await zoomTo(2);
  await drag(wheel('分钟'), -20);
  assert.equal((await getAppointment()).dailyAt, '21:14');
  await assertWire(outputWire, 'output');
  await zoomTo(0.9);

  await selectMode('一次定时');
  assert.equal(await getAppointment(), undefined);
  await assertCapsuleDrag(trigger.locator('.workflow-trigger-watch'));
  await assertWire(outputWire, 'output');
  await drag(wheel('小时'), 80);
  await schedule.getByRole('alert').filter({ hasText: '请选择未来的日期和时间' }).waitFor();
  assert.equal(await wheel('小时').innerText(), '09', 'past hour remains in the unarmed draft');
  await schedule.getByRole('switch', { name: '开启定时' }).click();
  assert.equal(await getAppointment(), undefined, 'enabling a user-edited invalid draft does not replace it');
  assert.equal(await wheel('小时').innerText(), '09');
  await drag(wheel('日'), -20);
  await schedule.getByText('待触发', { exact: true }).waitFor();
  assert.equal((await getAppointment()).at, new Date(2030, 0, 3, 9, 10).getTime(), 'choosing tomorrow arms the retained hour');
  await selectMode('手动点击');
  await selectMode('一次定时');
  await page.clock.setFixedTime(new Date(2030, 0, 2, 14, 10));
  await schedule.getByRole('switch', { name: '开启定时' }).click();
  await schedule.getByText('待触发', { exact: true }).waitFor();
  assert.equal((await getAppointment()).at, new Date(2030, 0, 2, 15, 10).getTime(), 'an untouched expired default refreshes at activation');
  await page.clock.setFixedTime(new Date(2030, 0, 2, 12, 10));
  await selectMode('手动点击');
  await selectMode('一次定时');
  await schedule.getByRole('switch', { name: '开启定时' }).click();
  await schedule.getByText('待触发', { exact: true }).waitFor();
  const previousOnce = await getAppointment();
  assert.equal(previousOnce.at, new Date(2030, 0, 2, 13, 10).getTime());
  assert.equal(previousOnce.dailyAt, undefined);
  await drag(wheel('小时'), 40);
  await schedule.getByRole('alert').filter({ hasText: '请选择未来的日期和时间' }).waitFor();
  assert.deepEqual(await getAppointment(), previousOnce, 'past edits leave the previous valid appointment intact');
  assert.equal(await wheel('小时').innerText(), '13');
  await page.evaluate(async () => {
    const c = window.scheduleController;
    await c.edit(c.document.nodes.map(node => node.id === 'timer' ? {
      ...node, triggerSchedule: { ...node.triggerSchedule, at: new Date(2032, 0, 31, 13, 10).getTime() },
    } : node));
  });
  await drag(wheel('月'), -20);
  await schedule.getByRole('alert').waitFor({ state: 'detached' });
  assert.equal((await getAppointment()).at, new Date(2032, 1, 29, 13, 10).getTime(), 'January 31 clamps to leap-day in February');
  await drag(wheel('日'), -20);
  assert.equal((await getAppointment()).at, new Date(2032, 1, 1, 13, 10).getTime(), 'day drum wraps within the selected month');
  await screenshot('once-dark');
  await selectMode('每天定时');
  assert.equal(await getAppointment(), undefined);
  await schedule.getByRole('switch', { name: '开启定时' }).click();
  await schedule.getByText('待触发', { exact: true }).waitFor();
  await screenshot('card-dark');
  await wheel('小时').click();
  await screenshot('wheel-dark', layer);
  await wheel('小时').press('Escape');
  await page.evaluate(() => document.documentElement.dataset.theme = 'light');
  await screenshot('card-light');
  await wheel('小时').click();
  await screenshot('wheel-light', layer);
  await wheel('小时').press('Escape');
  await trigger.locator('header strong').hover();
  await trigger.getByRole('button', { name: '复制卡片', exact: true }).click();
  assert.equal(await page.evaluate(() => window.scheduleController.document.nodes.filter(node => node.kind === 'trigger' && node.triggerSchedule).length), 1);
  await schedule.getByRole('switch', { name: '取消定时' }).click();
  await page.waitForFunction(() => !window.scheduleController.document.nodes[0].triggerSchedule);
  assert.equal(await modes.innerText(), '每天定时');
  await selectMode('手动点击');
  await hoverSlate();
  await slate.hover();
  await screenshot('manual-light', stick);
  await selectMode('上游完成');
  await screenshot('completion-light');
  await selectMode('一次定时');
  await screenshot('once-light');
  for (const [status, label] of [['failed', '启动失败'], ['missed', '已错过']]) {
    await page.evaluate(async status => {
      const c = window.scheduleController;
      await c.edit(c.document.nodes.map(node => node.id === 'timer' ? {
        ...node, triggerSchedule: { id: status, status, at: new Date(2030, 0, 2, 15, 0).getTime() },
      } : node));
    }, status);
    await schedule.getByText(label, { exact: true }).waitFor();
    assert.match(await trigger.getAttribute('class'), /canvas-card-error/);
    for (const theme of ['dark', 'light']) {
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      const visual = await schedule.evaluate(element => {
        const status = element.querySelector('.workflow-schedule-status');
        const icon = element.querySelector('.trigger-watch-icon');
        const watch = element.querySelector('.workflow-trigger-watch');
        return { text: getComputedStyle(status).color, icon: getComputedStyle(icon).color, border: getComputedStyle(watch).borderTopColor };
      });
      assert.equal(visual.text, visual.icon);
      assert.equal(visual.text, visual.border);
      await screenshot(`${status}-${theme}`);
    }
  }
  await selectMode('手动点击');
  const timezone = await page.context().newCDPSession(page);
  await timezone.send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  await page.clock.setFixedTime(new Date('2030-11-03T03:30:00Z'));
  await selectMode('一次定时');
  await page.clock.setFixedTime(new Date('2030-11-03T05:30:00Z'));
  await schedule.getByRole('switch', { name: '开启定时' }).click();
  await schedule.getByText('待触发', { exact: true }).waitFor();
  assert.equal((await getAppointment()).at, Date.parse('2030-11-03T06:30:00Z'), 'refresh chooses the future instance of the repeated local hour');
  console.log('PASS four trigger modes, slate take/link and stable wiring, capsule drag, five-row wheels, local calendar validation, switches, copy, both themes and scheduler recovery');
} finally { await browser.close(); await server.close(); }

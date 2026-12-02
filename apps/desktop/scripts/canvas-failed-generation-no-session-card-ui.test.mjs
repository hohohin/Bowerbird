import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
process.chdir(root);
const entry = 'scripts/fixtures/canvas-reference/preview.html';
const server = await createServer({ root, cacheDir: '.tmp/failed-workflow-generation-vite', optimizeDeps: { entries: [entry] },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const reason = '即梦网页控件未能确认生成参数，本次未发起生成。';
  await page.addInitScript(reason => {
    let internals;
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, get: () => internals, set(value) {
      const invoke = value.invoke;
      internals = { ...value, invoke(command, args) {
        if (command === 'generation_history') return Promise.resolve({ session_id: null, turns: [], references: [] });
        if (command === 'generation_diagnostics') return Promise.resolve({ schemaVersion: 1, jobId: args.jobId, task: null,
          attempts: [{ attemptId: args.jobId, jobId: args.jobId, turnKey: args.jobId.slice(4), error: reason,
            status: 'failed', phase: 'execution', request: {}, createdAt: 1, updatedAt: 1 }] });
        return invoke(command, args);
      } };
    } });
  }, reason);
  await page.goto(new URL(entry, server.resolvedUrls.local[0]).href);
  await page.locator('[data-canvas-node-id="old"]').waitFor();

  const generator = page.locator('[data-workflow-card="generator"]');
  const promptCards = page.locator('.canvas-prompt-node');
  const sessionLinks = page.locator('path[data-workflow-session-link]');
  const details = generator.getByRole('alert').getByRole('button', { name: '查看生成详情' });
  const historyButton = generator.getByRole('button', { name: '生成历史' });
  const history = page.getByRole('dialog', { name: '生成历史' });
  const inspector = page.locator('[data-project-inspector]');

  async function board(turns, { picture = false, dissolved = false } = {}) {
    await page.evaluate(async ({ turns, picture, dissolved }) => {
      const { newWorkflowNode } = await import('/src/lib/canvasWorkflow.ts');
      const graph = window.snapshot(), base = graph.nodes[0];
      const group = 'workflow:["p","generator"]';
      const sessions = turns.map(([id, status], index) => ({ ...base, id, kind: 'prompt', assetId: null, role: null,
        x: 620, y: 130 + index * 200, width: 260, height: 150, createdAt: index + 1,
        payloadJson: JSON.stringify({ schema_version: 1, job_id: `job-${id}`, turn_key: id, status, text: `生成轮次 ${id}`,
          provider: 'codex', workflow_generation_group: group, generation_group_dissolved: dissolved && index === 0 }) }));
      graph.nodes = sessions;
      graph.edges = [];
      if (picture) {
        graph.nodes = [...sessions, { ...base, id: 'gen-output:job-first:first:a', kind: 'asset', role: 'output', assetId: 'a',
          x: 620, y: 130, outputIsVideo: false, createdAt: 1, payloadJson: JSON.stringify({ schema_version: 1,
            snapshot: { name: '测试图片', width: 190, height: 150 }, workflow_generation_group: group,
            generation_group_dissolved: dissolved, execution: { job_id: 'job-first', turn_key: 'first' } }) }];
      }
      graph.view = { ...graph.view, zoom: 1, panX: 40, panY: 40 };
      sessionStorage.setItem('reference-fixture', JSON.stringify(graph));
      const card = { ...newWorkflowNode('generation', 150, 130, 'codex'), id: 'generator', prompt: '生成一只鸟',
        activeSessionNodeId: sessions.at(-1).id, sessionNodeIds: sessions.map(session => session.id) };
      sessionStorage.setItem('workflow-p', JSON.stringify({ revision: 1, document: { schema_version: 1, nodes: [card], run: null } }));
    }, { turns, picture, dissolved });
    await page.reload();
  }

  async function noSessionCards(stage) {
    assert.equal(await promptCards.count(), 0, `${stage}: no prompt card`);
    assert.equal(await sessionLinks.count(), 0, `${stage}: no session link`);
  }

  async function readHistory(ids) {
    await historyButton.click();
    await history.waitFor();
    assert.deepEqual(await history.locator('[data-workflow-history-session]').evaluateAll(rows => rows.map(row => row.dataset.workflowHistorySession)), ids);
  }

  async function closeDetails() {
    await inspector.getByText(reason, { exact: true }).waitFor();
    await inspector.getByTitle('关闭详情（进行中的任务不会中断）').click();
  }

  async function setStatus(id, status) {
    await page.evaluate(async ({ id, status }) => {
      const { api } = await import('/src/lib/api.ts');
      const node = window.snapshot().nodes.find(node => node.id === id);
      await api.projectCanvasNoteUpdate(id, JSON.stringify({ ...JSON.parse(node.payloadJson), status }));
      window.emitChange();
    }, { id, status });
  }

  await board([['first', 'failed']]);
  await details.waitFor();
  await noSessionCards('first failure');
  await details.click();
  await closeDetails();
  await readHistory(['first']);
  await history.locator('[data-workflow-history-session="first"]').click();
  await closeDetails();

  await page.evaluate(() => {
    const selector = '.canvas-prompt-node, path[data-workflow-session-link]';
    let flashes = 0;
    const count = records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) flashes++;
      }
    };
    const observer = new MutationObserver(count);
    observer.observe(document.body, { childList: true, subtree: true });
    window.stopSessionTrace = () => { count(observer.takeRecords()); observer.disconnect(); return flashes; };
  });
  await page.evaluate(async () => {
    const { canvasWorkflowController } = await import('/src/lib/canvasWorkflowRuntime.ts');
    const controller = canvasWorkflowController('p');
    await controller.edit(controller.document.nodes.map(node => ({ ...node, activeSessionNodeId: null })));
  });
  await details.waitFor({ state: 'detached' });
  await readHistory(['first']);
  await noSessionCards('retry preparation');
  await page.keyboard.press('Escape');
  await page.evaluate(async () => {
    const { api } = await import('/src/lib/api.ts');
    const { canvasWorkflowController } = await import('/src/lib/canvasWorkflowRuntime.ts');
    const controller = canvasWorkflowController('p');
    const first = window.snapshot().nodes.find(node => node.id === 'first');
    await controller.edit(controller.document.nodes.map(node => ({ ...node, activeSessionNodeId: 'second', sessionNodeIds: ['first', 'second'] })));
    await api.projectCanvasNodeCreate({ ...first, id: 'second', y: first.y + 220, createdAt: first.createdAt + 1,
      payloadJson: JSON.stringify({ ...JSON.parse(first.payloadJson), job_id: 'job-second', turn_key: 'second', status: 'running' }) });
    window.emitChange();
  });
  await page.locator('[data-workflow-card="generator"].canvas-card-running').waitFor();
  await noSessionCards('retry running');
  await setStatus('second', 'failed');
  await details.waitFor();
  await readHistory(['second', 'first']);
  await noSessionCards('retry failed');
  assert.equal(await page.evaluate(() => window.stopSessionTrace()), 0, 'retry never mounts a session card or link between states');
  console.log('PASS first failure and retry preparation, running and repeated failure, with exact details and history');

  await board([['first', 'running']]);
  const running = page.locator('[data-workflow-card="generator"].canvas-card-running');
  await running.waitFor();
  await setStatus('first', 'cancelled');
  await running.waitFor({ state: 'detached' });
  await readHistory(['first']);
  await history.getByText('已取消', { exact: true }).waitFor();
  await noSessionCards('first run cancelled');
  assert.equal(await details.count(), 0);
  console.log('PASS first cancellation keeps its history and adds no session card or link');

  await board([['first', 'done'], ['second', 'cancelled_local']], { picture: true });
  const gallery = page.locator('[data-canvas-node-id="first"].canvas-prompt-node.is-image-only');
  await gallery.locator('[data-conversation-image="a"]').waitFor();
  assert.equal(await promptCards.count(), 1, 'the cancelled rerun keeps the existing gallery');
  assert.equal(await page.locator('.canvas-prompt-node:not(.is-image-only)').count(), 0);
  console.log('PASS cancelled rerun keeps the existing image-only gallery');

  await setStatus('second', 'failed');
  const galleryFailure = gallery.getByRole('button', { name: /本轮生成失败.*查看详情/ });
  await galleryFailure.waitFor();
  assert.equal(await generator.count(), 0, 'the failed rerun leaves the generator folded in its gallery');
  await galleryFailure.click();
  await closeDetails();
  await page.mouse.move(2, 2);
  console.log('PASS failed rerun keeps the image-only gallery, folded generator and exact failure details');

  await board([['first', 'done'], ['second', 'failed']], { picture: true, dissolved: true });
  await page.locator('[data-canvas-node-id="gen-output:job-first:first:a"]').waitFor();
  await noSessionCards('failed rerun after dissolution');
  assert.deepEqual(errors, []);
  console.log('PASS failed rerun after dissolution keeps its independent image without a session card or link');
} finally {
  await browser?.close();
  await server.close();
}

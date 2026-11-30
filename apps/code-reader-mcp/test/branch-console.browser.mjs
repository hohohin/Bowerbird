import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { chromium } from '../../html-renderer/node_modules/playwright/index.mjs';
import { fixture } from './branch-fixture.mjs';
import { createSnapshotReader } from '../snapshot-store.mjs';
import { callTool } from '../core.mjs';

test('developer can publish a branch and see a failed coverage check from the local console', async t => {
  const f = await fixture(t);
  const linked = await f.linkTopic();
  const before = f.git('status', '--porcelain');
  const trees = f.git('worktree', 'list', '--porcelain');
  const reader = createSnapshotReader(f.output);
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  try {
    const page = await browser.newPage();
    await page.route('**/api/services', route => route.fulfill({ json: {
      gpt: { state: 'degraded', process: 'running', controlPlane: { state: 'backoff', reason: 'network_error', consecutiveFailures: 5 }, proxy: 'unhealthy' },
      gemini: { state: 'healthy', process: 'running', http: 'healthy', ssh: 'connected', interface: 'Fixture WLAN' },
    } }));
    await page.goto(f.app.origin);
    await page.locator('#gpt-service').getByText(/network_error/).waitFor();
    await page.locator('#gemini-service').getByText(/SSH 连接已建立/).waitFor();
    await page.getByRole('button', { name: '刷新状态' }).click();
    await page.getByRole('button', { name: '一键更新当前快照' }).click();
    await page.getByRole('status').filter({ hasText: '覆盖检查已通过' }).waitFor();
    assert.equal(callTool(reader(), 'project_overview').branch, 'main');
    assert.equal(callTool(reader(), 'project_overview').isDirty, true);
    const topic = page.getByRole('row').filter({ hasText: 'topic/green' });
    await topic.getByText('外部工作树 · ' + path.basename(linked.root), { exact: true }).waitFor();
    await topic.getByText('默认含工作区改动', { exact: true }).waitFor();
    const clean = topic.getByRole('checkbox', { name: '仅导出干净 HEAD' });
    assert.equal(await clean.isChecked(), false);
    await page.getByRole('row').filter({ hasText: 'broken' }).getByText('分支提交', { exact: true }).waitFor();
    await topic.getByRole('button', { name: '更新快照 topic/green' }).click();
    await page.getByRole('status').filter({ hasText: '覆盖检查已通过' }).waitFor();
    assert.equal(callTool(reader(), 'project_overview').isDirty, true);
    assert.equal(callTool(reader(), 'read_file', { path: 'PROJECT.md' }).lines[0].text, 'linked unstaged');
    assert.match(await page.locator('#snapshot').innerText(), /有未提交修改/);

    await clean.press('Space');
    assert.equal(await clean.isChecked(), true);
    await page.getByRole('button', { name: '更新快照 topic/green' }).click();
    await page.getByRole('status').filter({ hasText: '覆盖检查已通过' }).waitFor();
    const expected = f.branches.find(row => row.branch === 'topic/green');
    const overview = callTool(reader(), 'project_overview');
    assert.equal(overview.branch, expected.branch);
    assert.equal(overview.revision, expected.revision);
    assert.equal(overview.isDirty, false);
    assert.equal(callTool(reader(), 'read_file', { path: 'PROJECT.md' }).lines[0].text, 'topic commit');
    assert.match(await page.locator('#snapshot').innerText(), /干净/);
    await page.getByRole('button', { name: '更新快照 broken' }).click();
    await page.getByRole('status').filter({ hasText: 'apps/a/large.ts' }).waitFor();
    assert.match(await page.locator('#snapshot').innerText(), /topic\/green/);
    assert.deepEqual(callTool(reader(), 'project_overview'), overview);
    assert.equal(f.git('status', '--porcelain'), before);
    assert.equal(f.git('worktree', 'list', '--porcelain'), trees);
  } finally { await browser.close(); }
});

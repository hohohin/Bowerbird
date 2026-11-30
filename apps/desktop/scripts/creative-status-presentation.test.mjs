import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, transformWithEsbuild } from 'vite';

// Exercise the presentation mappings still used by the canvas cards.
const server = await createServer({ cacheDir: '.tmp/creative-status-vite', server: { middlewareMode: true, hmr: false, watch: null } });
try {
  const { generationStatusLabel } = await server.ssrLoadModule('/src/lib/generationStatus.ts');
  const { cloudAgentStatusLabel, cloudAgentStepLabel } = await server.ssrLoadModule('/src/lib/cloudAgent.ts');
  assert.equal(generationStatusLabel('failed'), '生成失败');
  assert.equal(generationStatusLabel('done'), '已完成');
  assert.equal(generationStatusLabel('future_private_status'), '正在确认生成状态');
  assert.equal(cloudAgentStatusLabel('failed'), '执行失败');
  assert.equal(cloudAgentStatusLabel('future_private_status'), '正在确认任务状态');
  assert.equal(cloudAgentStepLabel('diagnose_feedback'), '分析修改意见');
  assert.equal(cloudAgentStepLabel('future_private_step'), '当前任务步骤');

  const classification = await readFile('src/components/LocalClassificationDialog.tsx', 'utf8');
  const compile = dev => transformWithEsbuild(classification, 'LocalClassificationDialog.tsx', { loader: 'tsx', charset: 'utf8', minifySyntax: true, define: { 'import.meta.env.DEV': String(dev) } });
  assert.doesNotMatch((await compile(false)).code, /查看 Jev 原始返回/);
  assert.match((await compile(true)).code, /查看 Jev 原始返回/);
  console.log('PASS: generation and Agent status mappings use safe Chinese labels; raw classification details are development-only');
} finally {
  await server.close();
}

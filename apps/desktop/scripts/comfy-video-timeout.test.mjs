import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const server = await createServer({
  root: fileURLToPath(new URL('../', import.meta.url)),
  configFile: false,
  appType: 'custom',
  server: { middlewareMode: true, watch: null, ws: false },
});
after(() => server.close());
const { CanvasWorkflowController } = await server.ssrLoadModule('/src/lib/canvasWorkflowRuntime.ts');
const { newWorkflowNode } = await server.ssrLoadModule('/src/lib/canvasWorkflow.ts');
const { DEFAULT_COMFY_VIDEO } = await server.ssrLoadModule('/src/lib/comfyVideo.ts');

const second = 1000, minute = 60 * second, hour = 60 * minute;
const timeoutMessage = '等待结果超时，请稍后继续查询原任务。';
const running = { status: 'running', message: '生成中' };
const asset = { id: 'video-asset' };
const completed = { status: 'done', message: '已完成', asset };
const r2v = {
  ...DEFAULT_COMFY_VIDEO, mode: 'r2v', prompt: '多素材参考', firstFrame: '',
  referenceImages: ['image'], referenceVideos: ['clip'], referenceAudios: ['recording'],
};
const active = () => false;

function fixture(t, { prepare = 0, startDelay = 0, video = () => running, upstream, jobId } = {}) {
  let elapsed = 0, submittedAt;
  t.mock.method(Date, 'now', () => elapsed);
  t.mock.method(globalThis, 'setTimeout', (finish, delay) => {
    elapsed += delay;
    queueMicrotask(finish);
  });

  const node = { ...newWorkflowNode('comfy-video', 0, 0, 'codex'), id: 'video' };
  const controller = new CanvasWorkflowController('project', { getState: () => ({ cloudAuth: { user_id: 'tester' } }) });
  controller.document = {
    ...controller.document,
    nodes: [node],
    runs: [{ id: 'run', accountId: 'tester', steps: { [node.id]: { status: 'pending', jobId } } }],
  };
  const saved = [], delivered = [], calls = [], reads = [];
  t.mock.method(controller, 'saveRun', async (run, nodes = controller.document.nodes) => {
    saved.push(run.steps[node.id]);
    controller.document = { ...controller.document, runs: [run], nodes };
  });
  t.mock.method(controller, 'deliverMediaAsset', async (_run, _node, result) => delivered.push(result.id));
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, args) => {
    if (command === 'comfy_video_environment') {
      return { phase: elapsed >= prepare ? 'ready' : 'starting', endpoint: args.endpoint, message: '准备中' };
    }
    if (command === 'comfy_video') {
      calls.push({ ...args, at: elapsed });
      if (args.action === 'start') {
        assert.equal(controller.run('run').steps[node.id].jobId, args.requestId);
        elapsed += startDelay;
        submittedAt = elapsed;
        return running;
      }
      assert.equal(args.action, 'status');
      return video(elapsed - (submittedAt ?? 0), delay => { elapsed += delay; });
    }
    if (command === 'project_canvas_get' && upstream) {
      reads.push(elapsed);
      return { nodes: [{ id: 'upstream', kind: 'prompt', payloadJson: JSON.stringify(upstream) }] };
    }
    if (command === 'plugin:event|emit') return;
    throw new Error(`Unexpected IPC: ${command}`);
  } } };
  t.after(() => { delete globalThis.window; });

  return {
    calls, delivered, saved, reads, elapsed: () => elapsed,
    runVideo: input => controller.runComfyVideo('run', node, active, input),
    waitForInput: () => controller.resolveInputGenerations('run', node, [{ type: 'image', nodeIds: ['upstream'] }], active),
    resultNode: () => controller.document.nodes[0],
  };
}

test('R2V keeps polling and delivers the original video at 45 minutes', async t => {
  const f = fixture(t, { video: elapsed => elapsed >= 45 * minute ? completed : running });
  await f.runVideo(r2v);

  assert.deepEqual(f.delivered, [asset.id]);
  assert.deepEqual(f.resultNode().outputs.image.assetIds, [asset.id]);
  assert.equal(f.saved.at(-1).status, 'done');
  assert.deepEqual(f.calls.filter(call => call.action === 'start').map(call => call.input), [r2v]);
  assert.equal(f.calls.at(-1).at, 45 * minute);
  assert.ok(f.calls.every(call => call.requestId === f.calls[0].requestId));
});

test('40 minutes of preparation and the start response leave a full hour for R2V results', async t => {
  const generationTime = hour - 2 * second;
  const f = fixture(t, { prepare: 40 * minute, startDelay: 3 * minute,
    video: elapsed => elapsed >= generationTime ? completed : running });
  await f.runVideo(r2v);

  assert.equal(f.calls[0].action, 'start');
  assert.equal(f.calls[0].at, 40 * minute);
  assert.equal(f.calls.at(-1).at, 43 * minute + generationTime);
  assert.deepEqual(f.delivered, [asset.id]);
});

for (const transientFailure of [false, true]) {
  test(`R2V saves the timeout with its original job ${transientFailure ? 'during a status retry' : 'while polling'}`, async t => {
    const f = fixture(t, { video: elapsed => {
      if (transientFailure && elapsed >= hour - 2 * second) throw new Error('本机服务查询暂时中断');
      return running;
    } });
    await f.runVideo(r2v);

    assert.equal(f.elapsed(), hour);
    assert.equal(f.calls.filter(call => call.action === 'start').length, 1);
    assert.equal(f.calls.at(-1).at, hour - 2 * second);
    assert.deepEqual(f.saved.filter(step => step.status === 'waiting').map(step => [step.jobId, step.error]),
      [[f.calls[0].requestId, timeoutMessage]]);
    assert.deepEqual(f.delivered, []);
  });
}

test('a resumed job that passes the deadline on its first query keeps the timeout and job ID', async t => {
  const f = fixture(t, { jobId: 'original-job', video: (_elapsed, advance) => {
    advance(hour + second);
    throw new Error('本机服务查询暂时中断');
  } });
  await f.runVideo();

  assert.deepEqual(f.calls.map(call => [call.action, call.requestId]), [['status', 'original-job']]);
  assert.deepEqual(f.saved.filter(step => step.status === 'waiting').map(step => [step.jobId, step.error]),
    [['original-job', timeoutMessage]]);
});

for (const [provider, budget] of [['minimax-h3-image', hour], ['bowerbird-cloud-image_hd', 30 * minute]]) {
  test(`upstream ${provider} waits for ${budget / minute} minutes`, async t => {
    const f = fixture(t, { upstream: { provider, status: 'running' } });
    assert.equal(await f.waitForInput(), false);

    assert.equal(f.elapsed(), budget);
    assert.equal(f.reads.includes(45 * minute), budget === hour);
    assert.deepEqual(f.saved.at(-1), { status: 'pending', jobId: undefined, detail: '等待上游生成图片', error: timeoutMessage });
  });
}

test('cancelled_local ends upstream waiting immediately', async t => {
  const f = fixture(t, { upstream: { provider: 'minimax-h3-image', status: 'cancelled_local' } });
  await assert.rejects(f.waitForInput(), /上游生成任务未成功/);
  assert.deepEqual(f.reads, [0]);
  assert.equal(f.elapsed(), 0);
});

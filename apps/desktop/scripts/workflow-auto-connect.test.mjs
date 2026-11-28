import { prepareH3ImageOptimizationSource, restoreImageOptimization } from '../src/lib/h3PromptOptimization.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newWorkflowNode, generationInputNode, compileGenerationPrompt, compileAgentPrompt, h3ImageOptimizationPreview, renderGenerationDraft, workflowOrder, workflowInputValues, selectWorkflowVideoProvider } from '../src/lib/canvasWorkflow.ts';
import { planAutomaticConnection } from '../src/lib/workflowAutoConnect.ts';

const node = (id, kind = 'generation', rest = {}) => ({ ...newWorkflowNode(kind, 0, 0, 'codex'), id, ...rest });
const documentOutputs = [
  { type: 'text', binding: { canvasNodeId: 'document', cellId: '*text' } },
  { type: 'image', media: 'image', binding: { canvasNodeId: 'document', cellId: '*' } },
];
const source = (id, media = 'image') => ({ type: 'image', media, binding: { assetId: id, assetNodeId: `card-${id}` } });
test('a dimension wire resolves its saved text and source image for generation and agent cards', () => {
  const image = { type: 'image', media: 'image', binding: { assetId: 'photo', assetNodeId: 'source' } };
  const outputs = [{ type: 'text', binding: { ...image.binding, dimension: { title: '构图', body: '中心构图' } } }, image];
  for (const kind of ['generation', 'agent']) {
    const target = connect(node('target', kind), outputs);
    const values = workflowInputValues([target], target);
    assert.equal(values.text[0].text, '中心构图');
    assert.deepEqual(values.image[0].assetIds, ['photo']);
  }
});
test('H3 image optimization normalizes valid aliases and preserves unresolved user wording', () => {
  const draft = '@[shape] @[lighting] @图片1 @图2 @image3 @图片4 @image0 @图片A 图A';
  const source = prepareH3ImageOptimizationSource(draft, 3, { shape: '@图片3 @图片2', lighting: '柔光' });
  assert.equal(source, '<Picture 3> <Picture 2> 柔光 <Picture 1> <Picture 2> <Picture 3> @图片4 @image0 @图片A 图A');
  assert.throws(() => prepareH3ImageOptimizationSource('@[missing-chip]', 1), /尚未解析的引用/);
  assert.throws(() => prepareH3ImageOptimizationSource('{{REF_1}}', 1), /尚未解析的引用/);
});

test('H3 picture tags may be introduced or repeated, and must preserve every explicit source image', () => {
  for (const [source, result, count, expected] of [
    ['<Picture 1> 提供形状。', ' <picture\t 1> 提供形状，目标沿用 <PICTURE  1> 的轮廓。 ', 1, '<Picture 1> 提供形状，目标沿用 <Picture 1> 的轮廓。'],
    ['参考 @图片A。', '<Picture 1> 提供形状，<Picture 2> 提供色彩。', 2, '<Picture 1> 提供形状，<Picture 2> 提供色彩。'],
    ['画杯子。', ' 一只透明玻璃杯。 ', 0, '一只透明玻璃杯。'],
  ]) {
    assert.deepEqual(restoreImageOptimization(source, result, count), { text: expected, keptOriginal: false });
  }
  for (const [source, result, count] of [
    ['画杯子。', ' \n ', 2], ['画杯子。', '<Picture 3>', 2], ['画杯子。', '<Picture 0>', 2],
    ['画杯子。', '<Picture 1>', 0], ['参考 <Picture 1> 和 <Picture 2>', '参考 <Picture 2>', 2],
    ...['{{REF_1}}', '@[fake]', '<Video 1>', '<audio\t1>'].map(tag => ['参考 <Picture 1>', `<Picture 1> ${tag}`, 2]),
  ]) {
    assert.deepEqual(restoreImageOptimization(source, result, count, '@[original]'), { text: '@[original]', keptOriginal: true });
  }
});

test('generation compilation supplies the H3 image source and preserves its dimension text and assets', () => {
  const image = source('photo');
  const outputs = [{ type: 'text', binding: { ...image.binding, dimension: { title: '构图', body: '中心构图' } } }, image];
  const target = connect(node('generate'), outputs);
  target.prompt = '用 @[dim] 描绘 @[shape] 的树林';
  target.promptReferences = [{ id: 'dim', type: 'text', label: '构图', input: target.inputs.text[0] },
    { id: 'shape', type: 'image', label: '树林', input: target.inputs.image[0] }];
  const compiled = compileGenerationPrompt(target, workflowInputValues([target], target), [target], true);
  assert.deepEqual(compiled.assetIds, ['photo']);
  const normalized = prepareH3ImageOptimizationSource(target.prompt, compiled.assetIds.length, compiled.promptParts.references);
  assert.equal(normalized, '用 中心构图 描绘 <Picture 1> 的树林');
  const optimized = restoreImageOptimization(normalized, '以 <Picture 1> 的树林为主体，采用中心构图。', 1, target.prompt);
  assert.equal(optimized.keptOriginal, false);
  assert.equal(renderGenerationDraft(optimized.text, compiled.promptParts), '以 <Picture 1> 的树林为主体，采用中心构图。');
  const rejected = restoreImageOptimization(normalized, '秋天的树林。', 1, target.prompt);
  assert.equal(renderGenerationDraft(rejected.text, compiled.promptParts), compiled.prompt);
});

test('manual H3 preview maps ranked group images, resolved text, and a pending upstream slot', () => {
  const group = { groupId: 'private-folder', referenceRanks: [1, 0], assetIds: ['private-a', 'private-b'] };
  const pending = { nodeId: 'upstream', portId: 'image' };
  const cell = { canvasNodeId: 'private-note', cellId: 'private-cell' };
  const target = node('target', 'generation', { prompt: '@[group] @[pending] @[cell]', inputs: { image: [group, pending], text: [cell] },
    promptReferences: [{ id: 'group', type: 'image', input: group, label: '两张参考图' },
      { id: 'pending', type: 'image', input: pending, label: '上游图' }, { id: 'cell', type: 'text', input: cell, label: '灯光' }] });
  const nodes = [node('upstream'), target];
  const values = { image: [{ type: 'image', assetIds: group.assetIds }, { type: 'image' }], text: [{ type: 'text', text: '窗边柔光' }] };
  const { referenceCount, references } = h3ImageOptimizationPreview(target, values, nodes);
  assert.equal(referenceCount, 3);
  assert.equal(prepareH3ImageOptimizationSource(target.prompt, referenceCount, references), '<Picture 2> <Picture 1> <Picture 3> 窗边柔光');
});
test('whole text table reaches the Agent through native canvas input resolution', () => {
  const agent = connect(node('reader', 'agent'), documentOutputs);
  const table = { rows: [['标题', ''], ['第一屏', '内容']] };
  const values = workflowInputValues([agent], agent, (_, port) => port === '*'
    ? { type: 'image', assetIds: [] }
    : { type: 'text', text: JSON.stringify(table), table });
  assert.deepEqual(Object.values(JSON.parse(compileAgentPrompt(agent, values).source))[0].rows, table.rows);
});
test('Agent accepts a text-only loop row on a mixed wire but still requires independent image inputs', () => {
  const binding = { nodeId: 'loop', autoConnect: 'row', slot: 1 };
  const target = node('reader', 'agent', { prompt: '读取当前行', inputs: {
    text: [{ ...binding, portId: 'text' }], image: [{ ...binding, portId: 'image' }],
  } });
  const table = { rows: [['当前行', '']] };
  const values = { text: [{ type: 'text', text: JSON.stringify(table), table }], image: [{ type: 'image', assetIds: [] }] };
  const result = compileAgentPrompt(target, values);
  assert.deepEqual(Object.values(JSON.parse(result.source))[0].rows, table.rows);
  assert.deepEqual(result.assetIds, []);
  target.inputs.image[0].autoConnect = 'separate';
  assert.throws(() => compileAgentPrompt(target, values), /没有可用图片/);
});
const connect = (target, outputs) => {
  const plan = planAutomaticConnection([target], outputs, target.id);
  assert.equal(plan.error, null);
  const inputs = { ...target.inputs };
  for (const { inputId, binding } of plan.bindings) inputs[inputId] = [...(inputs[inputId] ?? []), { ...binding, autoConnect: 'one-wire' }];
  return { ...target, inputs };
};

test('a collapsed receiver rejects its exact generated instances and edges from their downstream readers', () => {
  const target = node('generator');
  const original = { type: 'image', media: 'image', binding: { assetId: 'image', assetNodeId: 'generated-image' } };
  const copy = { ...original, binding: { ...original.binding, assetNodeId: 'copied-image' } };
  const gallery = { type: 'image', binding: { canvasNodeId: 'gallery', cellId: 'image' } };
  const reader = node('reader', 'generation', { inputs: { image: [original.binding] } });
  const origins = new Map([['generated-image', target], ['gallery', target], ['reader-result', reader]]);
  const plan = output => planAutomaticConnection([target, reader], [output], target.id, origins);
  assert.match(plan(original).error, /自身/);
  assert.match(plan(gallery).error, /自身/);
  assert.match(plan({ ...original, binding: { nodeId: reader.id, portId: 'image' } }).error, /循环/);
  assert.match(plan({ ...original, binding: { assetId: 'other', assetNodeId: 'reader-result' } }).error, /循环/);
  assert.deepEqual(plan(copy).bindings[0].binding, { ...copy.binding, mediaFilter: ['image'] });
  assert.equal(plan({ ...original, binding: { assetId: 'image' } }).bindings.length, 1);
  assert.equal(planAutomaticConnection([target], [original], target.id).bindings.length, 1, 'ordinary static reference keeps its existing contract');
  const oldStaticReference = { ...target, inputs: { image: [original.binding] } };
  assert.equal(planAutomaticConnection([oldStaticReference], [copy], target.id, origins).bindings.length, 1,
    'an existing static reference does not prevent a different source from being connected');
});

test('collapsed video self-connection is rejected for the full video and both saved frame positions', () => {
  const target = node('video', 'generation', { generation: { media: 'video' } });
  const output = { type: 'image', media: 'video', binding: { assetId: 'clip', assetNodeId: 'generated-video' } };
  const origins = new Map([['generated-video', target]]);
  const firstOrLast = position => ({ ...output, media: 'image', binding: { ...output.binding, videoFrame: { position, assetId: `${position}-frame` } } });
  for (const candidate of [output, firstOrLast('first'), firstOrLast('last')]) {
    const plan = planAutomaticConnection([target], [candidate], target.id, origins);
    assert.match(plan.error, /自身/);
    assert.deepEqual(plan.bindings, []);
  }
  const copy = firstOrLast('last');
  copy.binding.assetNodeId = 'copied-video';
  const plan = planAutomaticConnection([target], [copy], target.id, origins);
  assert.deepEqual(plan.bindings[0].binding.videoFrame, { position: 'last', assetId: 'last-frame' });
  assert.equal(plan.bindings[0].binding.assetNodeId, 'copied-video');
});

test('completion accepts separate native conversations, deduplicates each and rejects content cards', () => {
  const first = { type: 'image', binding: { canvasNodeId: 'conversation-1', cellId: 'image' } };
  const second = { type: 'image', binding: { canvasNodeId: 'conversation-2', cellId: 'image' } };
  const target = connect(node('trigger', 'trigger'), [first]);
  assert.equal(target.inputs.completion[0].canvasNodeId, 'conversation-1');
  assert.deepEqual(planAutomaticConnection([target], [first], target.id), { bindings: [], error: null });
  assert.equal(planAutomaticConnection([target], [second], target.id).bindings[0].binding.canvasNodeId, 'conversation-2');
  assert.match(planAutomaticConnection([target], documentOutputs, target.id).error, /不能接收/);
});

test('whole card graph plans only the intersection and never mutates the document', () => {
  const target = node('target', 'instruction');
  const before = JSON.stringify(target);
  const plan = planAutomaticConnection([target], documentOutputs, 'target');
  assert.equal(plan.error, null);
  assert.deepEqual(plan.bindings.map(item => [item.inputId, item.binding.cellId]), [['image', '*']]);
  assert.equal(JSON.stringify(target), before);
  const both = planAutomaticConnection([node('both')], documentOutputs, 'both');
  assert.deepEqual(both.bindings.map(item => item.inputId), ['text', 'image']);
});

test('prewiring a producer without results succeeds, empty result fails at compilation', () => {
  const producer = node('source', 'instruction', { action: 'reuse' });
  const target = node('target');
  const plan = planAutomaticConnection([producer, target], [
    { type: 'text', binding: { nodeId: 'source', portId: 'text' } },
    { type: 'image', binding: { nodeId: 'source', portId: 'image' } },
  ], 'target');
  assert.equal(plan.error, null);
  assert.equal(plan.bindings.length, 2);
  const connected = connect(target, documentOutputs);
  assert.throws(() => compileGenerationPrompt(connected, { text: [{ type: 'text', text: '' }], image: [{ type: 'image', assetIds: [] }] }), /没有可用内容/);
  const imageOnly = compileGenerationPrompt({ ...connected, prompt: '使用参考图' }, { text: [{ type: 'text', text: '' }], image: [{ type: 'image', assetIds: ['a'] }] });
  assert.deepEqual(imageOnly.assetIds, ['a']);
});

test('text only receivers ignore image output without asking', () => {
  const target = node('loop', 'loop', { loopMode: 'rows' });
  const plan = planAutomaticConnection([target], documentOutputs, 'loop');
  assert.deepEqual(plan.bindings.map(item => item.inputId), ['text']);
});

test('new connections compile current text and deduplicate the same image from both projections', () => {
  const target = connect(node('target', 'generation', { prompt: '照此构图，使用暖色' }), documentOutputs);
  const values = { text: [{ type: 'text', text: '主体参考 @图片1', assetIds: ['a'], imageRefs: [{ token: '@图片1', asset_id: 'a' }] }], image: [{ type: 'image', assetIds: ['a', 'b'] }] };
  assert.equal(generationInputNode(target).inputs.text.length, 1);
  assert.equal(generationInputNode(target).inputs.image.length, 1);
  const compiled = compileGenerationPrompt(target, values);
  assert.equal(compiled.prompt, '照此构图，使用暖色\n\n【参考文本】\n主体参考 @图片1');
  assert.deepEqual(compiled.assetIds, ['a', 'b']);
  assert.equal(target.prompt, '照此构图，使用暖色');
});

test('upstream text can be the complete prompt without a manual token', () => {
  const target = connect(node('target'), [documentOutputs[0]]);
  assert.deepEqual(compileGenerationPrompt(target, { text: [{ type: 'text', text: '生成一片森林' }] }), { prompt: '生成一片森林', assetIds: [] });
});

test('explicit mention of an automatic source places it once and preserves numbering', () => {
  let target = connect(node('target', 'generation', { prompt: '@[photo] 然后 @[body]' }), documentOutputs);
  target.promptReferences = [
    { id: 'photo', type: 'image', label: '图片来源 1', input: target.inputs.image[0] },
    { id: 'body', type: 'text', label: '文本 1', input: target.inputs.text[0] },
  ];
  const values = { text: [{ type: 'text', text: '参考 @图片1', assetIds: ['a'], imageRefs: [{ token: '@图片1', asset_id: 'a' }] }], image: [{ type: 'image', assetIds: ['b', 'a'] }] };
  const compiled = compileGenerationPrompt(target, values);
  assert.equal(compiled.prompt, '@图片1 @图片2 然后 参考 @图片2');
  assert.deepEqual(compiled.assetIds, ['b', 'a']);
});

test('legacy unmentioned connections stay inactive while automatic dependencies enter the run', () => {
  const producer = node('source', 'instruction', { action: 'reuse' });
  const target = node('target', 'generation', { prompt: '原指令', inputs: { text: [{ nodeId: 'source', portId: 'text' }] } });
  assert.deepEqual(generationInputNode(target).inputs.text, []);
  assert.deepEqual(workflowOrder([producer, target], 'target'), ['target']);
  const automatic = { ...target, inputs: { text: [{ ...target.inputs.text[0], autoConnect: 'wire' }] } };
  assert.deepEqual(workflowOrder([producer, automatic], 'target'), ['source', 'target']);
  assert.equal(generationInputNode(automatic).inputs.text.length, 1);
});

test('automatic cloud Agent inputs are included once, legacy cloud references remain explicit', () => {
  const target = connect(node('target', 'agent', { agentTransport: 'cloud', prompt: '分析参考' }), documentOutputs);
  const values = { text: [{ type: 'text', text: '正文' }], image: [{ type: 'image', assetIds: ['a'] }] };
  assert.deepEqual(JSON.parse(compileAgentPrompt(target, values).source), { '引用文本 1': '正文' });
  assert.deepEqual(compileAgentPrompt(target, values).assetIds, ['a']);
  const mentioned = { ...target, prompt: '@[body]', promptReferences: [{ id: 'body', type: 'text', label: '文本 1', input: target.inputs.text[0] }] };
  assert.deepEqual(JSON.parse(compileAgentPrompt(mentioned, values).source), { '引用文本 1': '正文' });
  const legacy = { ...target, inputs: { text: [{ ...documentOutputs[0].binding }] } };
  assert.throws(() => compileAgentPrompt(legacy, {}), /没有可用文字/);
  assert.deepEqual(JSON.parse(compileAgentPrompt(legacy, values).source), { '引用文本 1': '正文' });
});

test('video and audio match capability, never the legacy image pipe name', () => {
  const image = node('image');
  assert.match(planAutomaticConnection([image], [source('video', 'video')], 'image').error, /不能接收/);
  const video = node('video', 'generation', { generation: { media: 'video' } });
  assert.equal(planAutomaticConnection([video], [source('movie', 'video'), source('audio', 'audio')], 'video').bindings.length, 2);
  const frames = { ...video, generation: { media: 'video', videoOptions: { kind: 'frames2video' } } };
  assert.match(planAutomaticConnection([frames], [source('movie', 'video')], 'video').error, /不能接收/);
  const producer = node('movie', 'generation', { generation: { media: 'video' } });
  assert.match(planAutomaticConnection([producer, image], [{ type: 'image', binding: { nodeId: 'movie', portId: 'image' } }], 'image').error, /不能接收/);
});

test('mixed and unknown containers bind a media projection for execution-time filtering', () => {
  const target = node('target');
  for (const media of [undefined, ['image', 'video', 'audio']]) {
    const plan = planAutomaticConnection([target], [{ type: 'image', media, binding: { canvasNodeId: 'table', cellId: '*' } }], 'target');
    assert.equal(plan.error, null);
    assert.deepEqual(plan.bindings[0].binding.mediaFilter, ['image']);
  }
});

test('H3 fills the first free frame, repeated source is a no-op, full frames reject atomically', () => {
  const empty = node('h3', 'comfy-video');
  const first = connect(empty, [source('a')]);
  assert.equal(first.inputs['first-frame'][0].assetId, 'a');
  assert.deepEqual(planAutomaticConnection([first], [source('a')], 'h3'), { bindings: [], error: null });
  const full = connect(first, [source('b')]);
  assert.equal(full.inputs['last-frame'][0].assetId, 'b');
  const rejected = planAutomaticConnection([full], [documentOutputs[0], source('c')], 'h3');
  assert.deepEqual(rejected.bindings, []);
  assert.match(rejected.error, /首尾帧已连接/);
});

test('switching a video card to H3 explains incompatible sources and accepts inputs for its active mode', () => {
  const video = node('target', 'generation', { generation: { media: 'video' } });
  const local = selectWorkflowVideoProvider(video, 'h3');
  const movie = node('movie', 'generation', { generation: { media: 'video' } });
  const videoOutput = { type: 'image', binding: { nodeId: 'movie', portId: 'image' } };
  for (const mode of ['frames', 'reference', 'text']) {
    const target = { ...local, comfyVideo: { ...local.comfyVideo, mode } };
    const plan = (...outputs) => planAutomaticConnection([movie, target], outputs, target.id);
    assert.deepEqual(plan(...documentOutputs).bindings.map(item => item.inputId),
      mode === 'text' ? ['text'] : ['text', 'first-frame']);
    if (mode === 'text') {
      assert.match(plan(source('photo')).error, /文生视频.*单图.*首尾帧/);
    } else {
      assert.match(plan(videoOutput).error, /从视频中截取/);
    }
    const audioWithText = plan(source('music', 'audio'), documentOutputs[0]);
    assert.equal(audioWithText.error, null);
    assert.deepEqual(audioWithText.bindings.map(item => item.inputId), ['reference-audio', 'text']);
    assert.deepEqual(audioWithText.bindings[0].binding.mediaFilter, ['audio']);
    assert.match(plan(source('one', 'audio'), source('two', 'audio')).error, /已连接一段录音/);
  }
});

test('switching away from H3 parks a local audio connection', () => {
  const audio = source('music', 'audio');
  const local = connect(node('h3', 'comfy-video'), [audio]);
  const remote = selectWorkflowVideoProvider(local, 'cloud');
  assert.equal(remote.inputs.image.length, 0);
  assert.equal(remote.inputs['reference-audio'], undefined);
  assert.deepEqual(selectWorkflowVideoProvider(remote, 'h3').inputs['reference-audio'], local.inputs['reference-audio']);
});

test('cycles and self-connections reject the entire planned relation', () => {
  const a = node('a', 'skill', { inputs: { image: [{ nodeId: 'b', portId: 'image' }] } });
  const b = node('b', 'skill');
  const output = { type: 'image', binding: { nodeId: 'a', portId: 'image' } };
  assert.match(planAutomaticConnection([a, b], [output], 'a').error, /自身/);
  assert.match(planAutomaticConnection([a, b], [output], 'b').error, /循环/);
  const writer = node('writer', 'text', { textTarget: { nodeId: 'table', cellId: 'cell', image: true }, inputs: { image: [{ nodeId: 'b', portId: 'image' }] } });
  assert.match(planAutomaticConnection([b, writer], [{ type: 'image', binding: { canvasNodeId: 'table', cellId: '*' } }], 'b').error, /循环/);
});

test('media-filtered instruction values defer count validation until asset filtering', () => {
  const target = connect(node('target', 'instruction', { action: 'reuse' }), [{ type: 'image', media: ['image', 'video'], binding: { canvasNodeId: 'table', cellId: '*' } }]);
  assert.equal(workflowInputValues([target], target, () => ({ type: 'image', assetIds: ['photo', 'video'] })).image[0].assetIds.length, 2);
});

test('completion observes video output without media filtering and deduplicates each producer', () => {
  const movie = node('movie', 'generation', { generation: { media: 'video' } });
  const trigger = node('trigger', 'trigger');
  const output = { type: 'image', media: 'video', binding: { nodeId: 'movie', portId: 'image' } };
  const plan = planAutomaticConnection([movie, trigger], [output], 'trigger');
  assert.equal(plan.error, null);
  assert.equal(plan.bindings[0].inputId, 'completion');
  assert.equal(plan.bindings[0].binding.mediaFilter, undefined);
  const multi = node('multi', 'instruction', { action: 'reuse' });
  const connected = { ...trigger, inputs: { completion: [{ nodeId: 'multi', portId: 'text' }] } };
  assert.deepEqual(planAutomaticConnection([multi, connected], [
    { type: 'text', binding: { nodeId: 'multi', portId: 'text' } },
    { type: 'image', binding: { nodeId: 'multi', portId: 'image' } },
  ], 'trigger'), { bindings: [], error: null });
});

test('a selection preserves each material wire and rejects incompatible media atomically', () => {
  const target = node('image-target');
  const images = Array.from({ length: 8 }, (_, index) => ({ ...source(String(index)), selectionWireId: 'wire-' + index }));
  const plan = planAutomaticConnection([target], images, target.id);
  assert.equal(plan.error, null);
  assert.deepEqual(plan.bindings.map(({ binding }) => binding.autoConnect), images.map(output => output.selectionWireId));
  const mixed = [...images, { ...source('audio', 'audio'), selectionWireId: 'wire-audio' }];
  const rejected = planAutomaticConnection([target], mixed, target.id);
  assert.ok(rejected.error);
  assert.deepEqual(rejected.bindings, []);
});

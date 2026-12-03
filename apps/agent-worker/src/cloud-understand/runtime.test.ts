import { createHash } from "node:crypto";
import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { Buffer } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND_OBSERVATION_TASK, loadBrandPrompt } from "../prompts/brand-visual.ts";

test("video analysis enables thinking and sends the complete audio/video file, returning transcript without reasoning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "replication-thinking-"));
  try {
    const path = join(dir, "reference.mp4");
    await new Promise<void>((resolve, reject) => execFile("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=32x32:r=1:d=1", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:v", "libx264", "-c:a", "aac", "-shortest", path], { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 }, error => error ? reject(error) : resolve()));
    const video = { mime: "video/mp4", base64: Buffer.from(readFileSync(path)).toString("base64"), duration: 1 };
    const result = { analysisText: "start: 0, end: 1\n红色画面，固定机位。", transcript: "测试语音", transcriptStatus: "transcribed" };
    const content = `【视频分析】\n${result.analysisText}\n【语音转写】\n${result.transcript}\n【转写状态】\ntranscribed`;
    const recorded = await runOnce(async () => ({ ok: true, status: 200, body: JSON.stringify({ choices: [{ finish_reason: "stop", message: { content, reasoning_content: "内部推理，不是分析结果" } }] }) }), baseConfig({ arkReplicationVideoModel: "doubao-seed-2-0-mini-260428" }), JSON.stringify({ schema_version: 1, operation: "video-analysis", image: null, instruction: null, mock_scenario: null, video }));
    const request = recorded.arkRequestBody as { model: string; thinking: { type: string }; max_tokens: number; response_format: { type: string }; messages: { content: { video_url?: { url: string; fps: number }; text?: string }[] }[] };
    equal(request.model, "doubao-seed-2-0-mini-260428");
    deepEqual(request.thinking, { type: "enabled" });
    equal(request.max_tokens, 6000);
    equal(request.response_format.type, "text");
    deepEqual(request.messages[0].content[0].video_url, { url: `data:video/mp4;base64,${video.base64}`, fps: 1 });
    ok(request.messages[0].content[1].text?.includes("转写必须依据实际音轨"));
    deepEqual(JSON.parse(recorded.finishBody?.resultText as string), result);
    for (const thinking of ["default", "disabled", "low", "medium", "high"]) {
      const configured = await runOnce(async () => ({ ok: true, status: 200, body: JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }) }), baseConfig({ arkReplicationVideoModel: "doubao-seed-2-0-mini-260428" }), JSON.stringify({ schema_version: 1, operation: "video-analysis", image: null, instruction: null, video: { ...video, settings: { fps: 2, transcribe: false, thinking } } }));
      const body = configured.arkRequestBody as typeof request & { reasoning_effort?: string };
      equal(body.thinking.type, thinking === "disabled" ? "disabled" : "enabled");
      equal(body.reasoning_effort, ["default", "disabled"].includes(thinking) ? undefined : thinking);
      equal(body.messages[0].content[0].video_url?.fps, 2);
      equal(JSON.parse(configured.finishBody?.resultText as string).transcript, "");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("replication rewrite uses its model and rejects truncated text without retrying", async () => {
  const input = JSON.stringify({ schema_version: 1, operation: "text-rewrite", image: null, instruction: null, mock_scenario: null, rewrite: { inputText: "原分镜", persona: "编导", rules: "保留节奏", product: null } });
  let calls = 0;
  const recorded = await runOnce(async () => { calls++; return { ok: true, status: 200, body: JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "截断" } }] }) }; }, baseConfig({ arkReplicationTextModel: "text-model" }), input);
  equal(calls, 1); equal(recorded.finishBody, null); equal(recorded.settleBody?.action, "fail");
  equal(recorded.settleBody?.safeErrorCode, "replication_result_truncated");
  ok(String(recorded.settleBody?.safeMessage).includes("截断"));
  const request = recorded.arkRequestBody as { model: string; thinking: { type: string }; messages: { role: string; content: string }[] };
  equal(request.thinking.type, "disabled");
  equal(request.model, "text-model"); equal(request.messages[0].role, "system"); equal(JSON.parse(request.messages[1].content).referenceText, "原分镜");
});

test("replication transport uncertainty keeps the original task unknown", async () => {
  const input = JSON.stringify({ schema_version: 1, operation: "text-rewrite", image: null, instruction: null, mock_scenario: null, rewrite: { inputText: "原文", persona: "编导", rules: "规范", product: null } });
  let calls = 0;
  const recorded = await runOnce(async () => { calls++; throw new Error("connection_reset"); }, baseConfig({ arkReplicationTextModel: "text-model" }), input);
  equal(calls, 1); equal(recorded.settleBody?.action, "outcome_unknown"); equal(recorded.finishBody, null);
});

import {
  burstBackoffMs,
  configFromEnv,
  runUnderstandWorker,
  visionPrompt,
  type UnderstandWorkerConfig,
  type WorkerFetch,
} from "./runtime.ts";

const CONTROL_URL = "https://example.supabase.co/functions/v1/understand-worker";
const INPUT_URL = "https://example.supabase.co/storage/input";

function baseConfig(overrides: Partial<UnderstandWorkerConfig> = {}): UnderstandWorkerConfig {
  return {
    controlUrl: CONTROL_URL,
    workerToken: "token",
    workerId: "understand-worker-1",
    concurrency: 1,
    arkApiKey: "ark-key",
    arkBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    arkVisionModel: "doubao-vision-model",
    mock: false,
    pollIntervalMs: 1,
    heartbeatIntervalMs: 1_000,
    burstRetryMax: 3,
    burstRetryBaseMs: 1,
    ...overrides,
  };
}

test("config requires understand control credentials and vision model", () => {
  const config = configFromEnv({
    UNDERSTAND_CONTROL_URL: CONTROL_URL,
    UNDERSTAND_WORKER_TOKEN: "token",
    UNDERSTAND_WORKER_ID: "understand-1",
    ARK_API_KEY: "ark-key",
    ARK_VISION_MODEL: "doubao-vision",
  });
  equal(config.workerId, "understand-1");
  equal(config.arkVisionModel, "doubao-vision");
  equal(config.mock, false);
  equal(config.pollIntervalMs, 2_000);
});

test("concurrency defaults to one and accepts decimal integers from 1 to 16", () => {
  const env = {
    UNDERSTAND_CONTROL_URL: CONTROL_URL, UNDERSTAND_WORKER_TOKEN: "token",
    ARK_API_KEY: "ark-key", ARK_VISION_MODEL: "doubao-vision",
  };
  for (const value of [undefined, "", " "]) {
    equal(configFromEnv({ ...env, UNDERSTAND_CONCURRENCY: value }).concurrency, 1);
  }
  for (const value of ["1", "4", "16"]) {
    equal(configFromEnv({ ...env, UNDERSTAND_CONCURRENCY: value }).concurrency, Number(value));
  }
  for (const value of ["0", "17", "abc", "4.5", "4x", "0x4"]) {
    throws(() => configFromEnv({ ...env, UNDERSTAND_CONCURRENCY: value }), { message: "UNDERSTAND_CONCURRENCY_invalid" });
  }
});

test("visionPrompt prefers the explicit instruction then falls back per operation", () => {
  const image = { mime: "image/jpeg" as const, base64: "abc" };
  equal(visionPrompt({ schema_version: 1, operation: "caption", image, instruction: " 自定义指令 ", mock_scenario: null }), "自定义指令");
  ok(visionPrompt({ schema_version: 1, operation: "autoname", image, instruction: null, mock_scenario: null }).includes("图片名称"));
  ok(visionPrompt({ schema_version: 1, operation: "classify", image, instruction: null, mock_scenario: null }).includes("[[CAT:"));
  ok(visionPrompt({ schema_version: 1, operation: "caption", image, instruction: null, mock_scenario: null }).includes("反推提示词"));
});

interface Recorded {
  controlActions: string[];
  finishBody: Record<string, unknown> | null;
  settleBody: Record<string, unknown> | null;
  arkRequestBody: unknown;
}

/** fake fetch：控制面按 action 应答，输入 URL 返回与 manifest hash 匹配的 request.json，方舟可注入行为。 */
function makeFetch(
  inputPayload: string,
  arkBehavior: (url: string) => Promise<{ ok: boolean; status: number; body: string }>,
): { fetch: WorkerFetch; recorded: Recorded } {
  const recorded: Recorded = { controlActions: [], finishBody: null, settleBody: null, arkRequestBody: null };
  let claimed = false;
  const fetch: WorkerFetch = async (url, request) => {
    const requestBody = typeof request?.body === "string" ? request.body : "{}";
    if (url === CONTROL_URL) {
      const body = JSON.parse(requestBody) as { action: string };
      recorded.controlActions.push(body.action);
      if (body.action === "claim") {
        if (claimed) return jsonResponse({ job: null });
        claimed = true;
        return jsonResponse({
          job: {
            id: "job-1",
            inputManifestHash: createHash("sha256").update(inputPayload).digest("hex"),
            attempt: 1,
          },
          lease: { leaseId: "lease-1", leaseSeconds: 90 },
          inputUrl: INPUT_URL,
        });
      }
      if (body.action === "heartbeat") return jsonResponse({ status: "running" });
      if (body.action === "submitted") return jsonResponse({ jobId: "job-1", status: "running" });
      if (body.action === "finish") {
        recorded.finishBody = body as unknown as Record<string, unknown>;
        return jsonResponse({ jobId: "job-1", status: "succeeded" });
      }
      recorded.settleBody = body as unknown as Record<string, unknown>;
      return jsonResponse({ jobId: "job-1", status: "failed" });
    }
    if (url === INPUT_URL) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => inputPayload,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }
    recorded.arkRequestBody = JSON.parse(requestBody);
    const outcome = await arkBehavior(url);
    return {
      ok: outcome.ok,
      status: outcome.status,
      headers: { get: () => null },
      text: async () => outcome.body,
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  return { fetch, recorded };
}

function jsonResponse(value: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(value),
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

const INPUT = JSON.stringify({
  schema_version: 1,
  operation: "caption",
  image: { mime: "image/jpeg", base64: "aGVsbG8=" },
  instruction: "请描述这张图片",
  mock_scenario: null,
});

test("brand observation task reaches Ark as maintained prompt text with the original image", async () => {
  const recorded = await runOnce(async () => ({ ok: true, status: 200, body: JSON.stringify({ choices: [{ message: { content: "- **品牌规范**\npalette | 主色 HEX | #123456" } }] }) }), baseConfig(), JSON.stringify({ ...JSON.parse(INPUT), instruction: BRAND_OBSERVATION_TASK }));
  const sent = recorded.arkRequestBody as { messages: Array<{ content: Array<{ type: string; text?: string }> }> };
  equal(sent.messages[0].content[0].type, "image_url");
  equal(sent.messages[0].content[1].text, loadBrandPrompt("observation"));
  equal(recorded.finishBody?.resultText, "- **品牌规范**\npalette | 主色 HEX | #123456");
});

async function runOnce(
  arkBehavior: Parameters<typeof makeFetch>[1],
  config = baseConfig(),
  inputPayload: string = INPUT,
) {
  const { fetch, recorded } = makeFetch(inputPayload, arkBehavior);
  const stop = { requested: false };
  const worker = runUnderstandWorker(config, fetch, stop);
  // 第一次 claim 领到任务并结算后，第二次 claim 返回空，随即请求停止。
  while (recorded.controlActions.filter((action) => action === "claim").length < 2) {
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 1));
  }
  stop.requested = true;
  await worker;
  return recorded;
}

test("success flow claims, submits, calls vision and finishes with result text", async () => {
  const recorded = await runOnce(async () => ({
    ok: true,
    status: 200,
    body: JSON.stringify({ choices: [{ message: { content: "  **类型**\nMock 图像描述  " } }] }),
  }));
  deepEqual(recorded.controlActions, ["claim", "submitted", "finish", "claim"]);
  equal((recorded.finishBody?.resultText as string).trim(), "**类型**\nMock 图像描述");
  const arkBody = recorded.arkRequestBody as { model: string; temperature: number; messages: unknown[] };
  equal(arkBody.model, "doubao-vision-model");
  equal(arkBody.temperature, 0.2);
});

test("three slots run concurrently with independent leases and one cleanup owner", async (t) => {
  const workerId = "w".repeat(120);
  const config = baseConfig({ concurrency: 3, workerId, heartbeatIntervalMs: 5 });
  const expectedIds = [1, 2, 3].map(n => workerId.slice(0, 118) + "-" + n);
  const stop = { requested: false };
  let now = Date.now();
  const cleanupAt = now + 10 * 60_000;
  t.mock.method(Date, "now", () => now);
  const jobs = new Map<string, string>();
  const calls: { worker: string; action: string; jobId: string; leaseId: string }[] = [];
  const renewed = new Set<string>();
  let active = 0;
  let peakActive = 0;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let releaseFirstSlot!: () => void;
  const otherSlotPolled = new Promise<void>(resolve => { releaseFirstSlot = resolve; });
  // Keep all provider requests in flight until every slot has renewed its lease.
  function checkReady() {
    if (active === 3 && renewed.size === 3) {
      now = cleanupAt;
      release();
    }
  }
  const fetch: WorkerFetch = async (url, request) => {
    if (url === CONTROL_URL) {
      const worker = request?.headers?.["x-worker-id"] ?? "";
      const body = JSON.parse(String(request?.body));
      calls.push({ worker, ...body });
      if (body.action === "claim") {
        if (jobs.has(worker)) {
          if (worker === expectedIds[0]) stop.requested = true;
          else releaseFirstSlot();
          return jsonResponse({ job: null });
        }
        const jobId = `job-${jobs.size + 1}`;
        jobs.set(worker, jobId);
        return jsonResponse({
          job: { id: jobId, inputManifestHash: createHash("sha256").update(INPUT).digest("hex"), attempt: 1 },
          lease: { leaseId: "lease-" + jobId, leaseSeconds: 90 }, inputUrl: INPUT_URL,
        });
      }
      if (body.action === "heartbeat") { renewed.add(worker); checkReady(); }
      // Let another slot poll past the cleanup deadline while the first is still settling.
      if (body.action === "finish" && worker === expectedIds[0]) await otherSlotPolled;
      return jsonResponse({});
    }
    if (url === INPUT_URL) return jsonResponse(JSON.parse(INPUT));
    active++;
    peakActive = Math.max(peakActive, active);
    checkReady();
    await ready;
    active--;
    return jsonResponse({ choices: [{ message: { content: "done" } }] });
  };
  const timeout = setTimeout(() => { stop.requested = true; release(); releaseFirstSlot(); }, 3_000);
  try {
    await runUnderstandWorker(config, fetch, stop);
  } finally {
    clearTimeout(timeout);
  }
  equal(peakActive, 3);
  deepEqual([...jobs.keys()].sort(), expectedIds);
  deepEqual(calls.filter(c => c.action === "cleanup_expired").map(c => c.worker), [expectedIds[0]]);
  for (const [worker, jobId] of jobs) {
    const leased = calls.filter(c => c.worker === worker && c.action !== "claim" && c.action !== "cleanup_expired");
    deepEqual(leased.filter(c => c.action !== "heartbeat").map(c => c.action), ["submitted", "finish"]);
    ok(leased.some(c => c.action === "heartbeat"));
    ok(leased.every(c => c.jobId === jobId && c.leaseId === "lease-" + jobId));
  }
});

test("known Ark moderation failure settles as fail with a safe code", async () => {
  const recorded = await runOnce(async () => ({
    ok: false,
    status: 400,
    body: JSON.stringify({ error: { code: "InputImageSensitiveContentDetected" } }),
  }));
  deepEqual(recorded.controlActions, ["claim", "submitted", "fail", "claim"]);
  equal(recorded.settleBody?.safeErrorCode, "content_moderation");
});

test("text-only autoname input sends a single text part to ark", async () => {
  // image=null（维度数据命名）：输入校验放行，方舟消息只含 text 部分（无 image_url）。
  const input = JSON.stringify({
    schema_version: 1,
    operation: "autoname",
    image: null,
    instruction: "下面是这张图片的生成参数（按【维度】标注）。请取名。",
    mock_scenario: null,
  });
  const recorded = await runOnce(async () => ({
    ok: true,
    status: 200,
    body: JSON.stringify({ choices: [{ message: { content: "雨夜霓虹" } }] }),
  }), baseConfig(), input);
  deepEqual(recorded.controlActions, ["claim", "submitted", "finish", "claim"]);
  equal(recorded.finishBody?.resultText, "雨夜霓虹");
  const arkBody = recorded.arkRequestBody as {
    messages: Array<{ content: Array<{ type: string; text?: string }> }>;
  };
  const parts = arkBody.messages[0].content;
  deepEqual(parts.map((part) => part.type), ["text"]);
  ok(parts[0].text?.includes("【维度】"));
});

test("transport error after submission settles as outcome_unknown", async () => {
  const recorded = await runOnce(async () => {
    throw new Error("connection_reset");
  });
  deepEqual(recorded.controlActions, ["claim", "submitted", "outcome_unknown", "claim"]);
  equal(recorded.settleBody?.safeErrorCode, "connection_reset");
});

test("mock mode returns canned text without contacting Ark", async () => {
  let arkCalled = false;
  const recorded = await runOnce(async () => {
    arkCalled = true;
    return { ok: true, status: 200, body: "{}" };
  }, baseConfig({ mock: true }));
  ok(!arkCalled);
  ok(typeof recorded.finishBody?.resultText === "string");
  equal(recorded.controlActions[2], "finish");
});

test("burstBackoffMs grows exponentially within a jitter band", () => {
  equal(burstBackoffMs(0, 1_000, () => 0), 1_000);
  equal(burstBackoffMs(0, 1_000, () => 0.99), 1_495);
  equal(burstBackoffMs(2, 1_000, () => 0.5), 5_000);
});

test("RequestBurstTooFast is retried with backoff and then succeeds", async () => {
  let arkCalls = 0;
  const recorded = await runOnce(async () => {
    arkCalls += 1;
    if (arkCalls <= 2) {
      return {
        ok: false,
        status: 429,
        body: JSON.stringify({ error: { code: "RequestBurstTooFast" } }),
      };
    }
    return {
      ok: true,
      status: 200,
      body: JSON.stringify({ choices: [{ message: { content: "重试后的描述" } }] }),
    };
  });
  equal(arkCalls, 3, "两次 429 后第三次成功");
  deepEqual(recorded.controlActions, ["claim", "submitted", "finish", "claim"]);
  equal(recorded.finishBody?.resultText, "重试后的描述");
});

test("burst retries exhausted settle as fail with provider_burst", async () => {
  let arkCalls = 0;
  const recorded = await runOnce(async () => {
    arkCalls += 1;
    return {
      ok: false,
      status: 429,
      body: JSON.stringify({ error: { code: "RequestBurstTooFast" } }),
    };
  }, baseConfig({ burstRetryMax: 1 }));
  equal(arkCalls, 2, "1 次重试用尽后停止");
  deepEqual(recorded.controlActions, ["claim", "submitted", "fail", "claim"]);
  equal(recorded.settleBody?.safeErrorCode, "provider_burst");
});

test("other 429 errors are not retried", async () => {
  let arkCalls = 0;
  const recorded = await runOnce(async () => {
    arkCalls += 1;
    return {
      ok: false,
      status: 429,
      body: JSON.stringify({ error: { code: "QuotaExceeded" } }),
    };
  });
  equal(arkCalls, 1, "非 RequestBurstTooFast 的 429 不重试");
  deepEqual(recorded.controlActions, ["claim", "submitted", "fail", "claim"]);
  equal(recorded.settleBody?.safeErrorCode, "provider_busy");
});

test("burst retry can be disabled via config", async () => {
  let arkCalls = 0;
  const recorded = await runOnce(async () => {
    arkCalls += 1;
    return {
      ok: false,
      status: 429,
      body: JSON.stringify({ error: { code: "RequestBurstTooFast" } }),
    };
  }, baseConfig({ burstRetryMax: 0 }));
  equal(arkCalls, 1);
  equal(recorded.settleBody?.safeErrorCode, "provider_burst");
});

import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { libraryVisualCredits, libraryVisualVideoKey, parseLibraryVisualVideo } from "../../../cloud/supabase/functions/_shared/library-visual.ts";
import { describeLibraryVisual, LIBRARY_VISUAL_MAX_TOKENS, LIBRARY_VISUAL_PROMPT, libraryVisualMessages, loadLibraryVisualMedia, normalizeShotFacts, parseLibraryVisualResult } from "./library-visual.ts";
import type { WorkerFetch } from "../cloud-generation/runtime.ts";
import { probeSilentH264Mp4 } from "../cloud-generation/video.ts";
import { configFromEnv, runUnderstandWorker } from "./runtime.ts";

const payload = new Uint8Array([1, 2, 3]);
function response(bytes: Uint8Array, status = 200, requestId?: string): Awaited<ReturnType<WorkerFetch>> {
  return {
    status,
    ok: status < 300,
    headers: { get: name => name === "x-request-id" ? requestId ?? null : null },
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
    text: async () => new TextDecoder().decode(bytes),
    body: {
      getReader() {
        let read = false;
        return {
          async read() { if (read) return { done: true }; read = true; return { done: false, value: bytes }; },
          async cancel() {},
        };
      },
    },
  };
}
const jsonResponse = (body: unknown, status: number, requestId: string) =>
  response(new TextEncoder().encode(JSON.stringify(body)), status, requestId);
const video = {
  mime: "video/mp4", sha256: createHash("sha256").update(payload).digest("hex"),
  bytes: payload.length, duration_ms: 5000, start_ms: 7200000, end_ms: 7205000, source_duration_ms: 7205000,
};

test("allows a bounded last segment beyond two hours and rounds once from original duration", () => {
  assert.deepEqual(parseLibraryVisualVideo(video), video);
  assert.equal(libraryVisualCredits(7200000, 3), 6);
  assert.equal(libraryVisualCredits(video.source_duration_ms, 3), 7);
  assert.throws(() => parseLibraryVisualVideo({ ...video, start_ms: 0 }), /invalid_library_visual_video/);
  assert.throws(() => parseLibraryVisualVideo({ ...video, duration_ms: 8000 }), /invalid_library_visual_video/);
  assert.throws(() => parseLibraryVisualVideo({ ...video, mime: "video/webm" }), /invalid_library_visual_video/);
  assert.throws(() => libraryVisualVideoKey("../other/asset"), /invalid_library_visual_job_id/);
});

test("checks the uploaded bytes before probing and rejects mismatched or oversized media", async () => {
  const jobId = "00000000-0000-0000-0000-000000000001";
  const url = `https://storage.example/storage/v1/object/sign/generation-temp/${libraryVisualVideoKey(jobId)}?token=opaque`;
  const fetch: WorkerFetch = async () => response(payload);
  const manifest = parseLibraryVisualVideo(video);
  const probe = async () => ({ width: 480, height: 270, fps: 1, durationMs: 5000 });
  assert.deepEqual(await loadLibraryVisualMedia(fetch, url, jobId, manifest, probe), payload);
  await assert.rejects(() => loadLibraryVisualMedia(fetch, url.replace(jobId, "00000000-0000-0000-0000-000000000002"), jobId, manifest, probe), /library_visual_signed_url_invalid/);
  await assert.rejects(() => loadLibraryVisualMedia(fetch, url, jobId, { ...manifest, sha256: "a".repeat(64) }, async () => {
    assert.fail("do not probe an unexpected object");
  }), /library_visual_upload_mismatch/);
  await assert.rejects(() => loadLibraryVisualMedia(fetch, url, jobId, manifest, async () => ({ ...await probe(), height: 481 })), /library_visual_media_invalid/);
  await assert.rejects(() => loadLibraryVisualMedia(fetch, url, jobId, manifest, async () => ({ ...await probe(), durationMs: 5300 })), /library_visual_media_invalid/);
});

test("uses the configured vision model and one silent video message in the provider request", async () => {
  const result = await describeLibraryVisual(async (url, request) => {
    assert.equal(url, "https://ark.example/chat/completions");
    assert.equal(request?.redirect, "error");
    assert.equal(request?.headers?.authorization, "Bearer test-only");
    const body = JSON.parse(String(request?.body));
    assert.equal(body.model, "visual-model");
    assert.equal(body.max_tokens, LIBRARY_VISUAL_MAX_TOKENS);
    assert.equal(body.messages[0].content[0].video_url.fps, 0.2);
    assert.equal(body.messages[0].content[0].video_url.url, "data:video/mp4;base64,AQID");
    assert.equal(body.messages[0].content[1].text, LIBRARY_VISUAL_PROMPT);
    assert.equal(body.response_format, undefined);
    return jsonResponse({ usage: { prompt_tokens: 321, completion_tokens: 6 },
      choices: [{ finish_reason: "stop", message: { content: "蓝色球场" } }] }, 200, "request-123");
  }, { baseUrl: "https://ark.example", apiKey: "test-only", model: "visual-model" }, payload);
  assert.equal(result.text, "蓝色球场");
  assert.equal(result.requestId, "request-123");
  assert.equal(result.usage.prompt_tokens, 321);
});

test("a provider timeout is ambiguous and retains usable request and usage evidence", async () => {
  await assert.rejects(() => describeLibraryVisual(async () => jsonResponse({ usage: { prompt_tokens: 22 } }, 504, "timeout-req"),
    { baseUrl: "https://ark.example", apiKey: "test-only", model: "visual-model" }, payload), (error: unknown) => {
    assert.equal((error as { ambiguous: boolean }).ambiguous, true);
    assert.deepEqual((error as { receipt: object }).receipt, { providerId: null, model: null, usage: { prompt_tokens: 22 }, requestId: "timeout-req" });
    return true;
  });
});

function nativeSample(audio: boolean): Uint8Array {
  return execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=32x32:r=2:d=1",
    ...(audio ? ["-f", "lavfi", "-i", "sine=frequency=440:duration=1"] : ["-an"]),
    "-c:v", "libx264", "-shortest", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
  ]);
}

test("native FFprobe accepts silent H.264 and rejects the same container with audio", async () => {
  assert.deepEqual(await probeSilentH264Mp4(nativeSample(false)), { width: 32, height: 32, durationMs: 1000, fps: 2 });
  await assert.rejects(() => probeSilentH264Mp4(nativeSample(true)), /invalid_silent_video_media/);
});

const shotFields = { description: "蓝色球场", first_frame_prompt: "网球场侧景", motion_prompt: "保持固定机位" };

for (const { name, shot, replies, action, safeCode } of [
  { name: "visual verifies staged video and fences provider POST", replies: ["ok"], action: "finish" },
  { name: "shot verifies staged video and fences provider POST", shot: true, replies: ["ok"], action: "finish" },
  { name: "visual retries RequestBurstTooFast and finishes", replies: ["RequestBurstTooFast", "ok"], action: "finish" },
  { name: "visual fails when the burst retry is exhausted", replies: ["RequestBurstTooFast", "RequestBurstTooFast"], action: "fail", safeCode: "provider_burst" },
  { name: "visual settles a non-burst 429 immediately", replies: ["QuotaExceeded"], action: "fail", safeCode: "provider_burst" },
  { name: "visual settles a 504 as unknown immediately", replies: ["timeout"], action: "outcome_unknown", safeCode: "provider_timeout" },
]) test(name, async (t) => {
  const output = shot ? JSON.stringify({ ...shotFields, facts: { shot_size: " 中景 " } }) : "蓝色画面";
  const expected = shot ? JSON.stringify({ ...shotFields, facts: { shot_size: "中景" } }) : output;
  const bytes = nativeSample(false);
  const jobId = "00000000-0000-0000-0000-000000000001";
  const leaseId = "00000000-0000-0000-0000-000000000002";
  const sha = (body: string | Uint8Array) => createHash("sha256").update(body).digest("hex");
  const manifest = parseLibraryVisualVideo({ mime: "video/mp4", bytes: bytes.length, sha256: sha(bytes), duration_ms: 1000,
    start_ms: 0, end_ms: 1000, source_duration_ms: 1000 });
  const controlUrl = "https://control.example/understand-worker";
  const mediaUrl = `https://storage.example/storage/v1/object/sign/generation-temp/${libraryVisualVideoKey(jobId)}?token=opaque`;
  const stop = { requested: false };
  const events: string[] = [];
  const warnings = t.mock.method(console, "warn", () => {});
  let providerCalls = 0;
  let settlement: Record<string, any> | undefined;
  const fetch: WorkerFetch = async (url, request) => {
    if (url === mediaUrl) { events.push("download"); return response(bytes); }
    if (url === "https://ark.example/chat/completions") {
      events.push("provider");
      const reply = replies[providerCalls++];
      if (reply !== "ok") {
        return jsonResponse({ error: { code: reply } }, reply === "timeout" ? 504 : 429, `error-${providerCalls}`);
      }
      if (shot) {
        const body = JSON.parse(String(request?.body));
        assert.equal(body.model, "shot-model");
        assert.equal(body.messages[0].content[0].video_url.fps, 1);
        assert.match(body.messages[0].content[1].text, /facts 为必填对象/);
        assert.equal(body.response_format.type, "json_object");
        assert.equal(body.max_tokens, 1500);
      }
      return jsonResponse({ id: "provider-1", service_tier:"default", usage: { prompt_tokens: 11,completion_tokens:9 },
        choices: [{ finish_reason: "stop", message: { content: output } }] }, 200, "provider-request");
    }
    assert.equal(url, controlUrl);
    const body = JSON.parse(String(request?.body));
    events.push(body.action);
    if (["finish", "fail", "outcome_unknown"].includes(body.action)) {
      stop.requested = true;
      settlement = body;
    }
    if (body.action === "claim") {
      assert.equal(body.libraryVisualCapable, true);
      return jsonResponse({ job: { id: jobId, inputManifestHash: sha(JSON.stringify(manifest)) },
        lease: { leaseId, leaseSeconds: 90 }, libraryVisual: { videoUrl: mediaUrl, video: manifest, shot } }, 200, "claim");
    }
    assert.equal(shot ? body.libraryShot : body.libraryVisual, true);
    assert.equal(body.leaseId, leaseId);
    return jsonResponse({ status: "ok", leaseExpiresAt: new Date(Date.now() + 90000).toISOString() }, 200, "control");
  };
  await runUnderstandWorker(configFromEnv({
    UNDERSTAND_CONTROL_URL: controlUrl, UNDERSTAND_WORKER_TOKEN: "test-only", ARK_API_KEY: "test-only",
    ARK_VISION_MODEL: "image", ARK_LIBRARY_VISUAL_MODEL: "visual", ARK_BASE_URL: "https://ark.example",
    UNDERSTAND_HEARTBEAT_INTERVAL_MS: "100", ARK_LIBRARY_SHOT_MODEL: shot ? "shot-model" : undefined,
    UNDERSTAND_BURST_RETRY_MAX: "1", UNDERSTAND_BURST_RETRY_BASE_MS: "10",
  }), fetch, stop);
  assert.deepEqual(events.filter(event => event !== "heartbeat"), ["claim", "download", "submitted", ...replies.map(() => "provider"), action]);
  const retries = warnings.mock.calls.map(call => JSON.parse(call.arguments[0]));
  assert.equal(retries.length, replies.length - 1);
  for (const retry of retries) {
    assert.equal(retry.event, "understand_burst_retry");
    assert.equal(retry.attempt, 1);
    assert.equal(retry.max, 1);
    assert.ok(retry.delay_ms >= 10 && retry.delay_ms <= 15);
  }
  assert.ok(settlement);
  assert.equal(settlement.safeErrorCode, safeCode);
  if (action === "finish") {
    assert.equal(settlement.resultText, expected);
    assert.equal(settlement.providerReceipt.requestId, "provider-request");
    assert.equal(settlement.providerReceipt.usage.prompt_tokens, 11);
    assert.equal(settlement.providerReceipt.sourceSegmentMs, 1000);
    if (shot) {
      assert.equal(settlement.providerReceipt.serviceTier, "default");
      assert.equal(settlement.providerReceipt.maxOutputTokens, 1500);
    }
  } else {
    assert.equal(settlement.providerReceipt.requestId, `error-${providerCalls}`);
  }
});

test("keeps usage counters without retaining unrelated provider text", () => {
  const valid = {
    id: "response-1", model: "doubao-vision", choices: [{ finish_reason: "stop", message: { content: " 蓝色球场 " } }],
    usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2, video_tokens: 10 }, secret: "drop" },
  };
  assert.deepEqual(parseLibraryVisualResult(valid), {
    text: "蓝色球场", providerId: "response-1", model: "doubao-vision",
    usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2, video_tokens: 10 } },
  });
  assert.throws(() => parseLibraryVisualResult({ ...valid, choices: [{ ...valid.choices[0], finish_reason: "length" }] }), /library_visual_result_invalid/);
  for (const usage of [{}, {prompt_tokens: "12", completion_tokens: 3}, {prompt_tokens: 12, completion_tokens: -3}]) {
    assert.throws(() => parseLibraryVisualResult({ ...valid, usage }), /library_visual_usage_invalid/);
  }
  assert.deepEqual(libraryVisualMessages(payload)[0].content.map(item => item.type), ["video_url", "text"]);
});

test("accepts a metered length-limited visual description from 20 characters", () => {
  const text = "蓝色球场上".repeat(4);
  const usage = { prompt_tokens: 120, completion_tokens: 20 };
  const result = (content: string, finish_reason: string) => ({
    id: "response-1", model: "visual-model", usage, choices: [{ finish_reason, message: { content } }],
  });
  const truncated = result(text, "length");
  assert.deepEqual(parseLibraryVisualResult(truncated, false), {
    text, providerId: "response-1", model: "visual-model", usage,
  });
  for (const invalid of [
    result(text.slice(1) + " ", "length"), result(text.repeat(801), "length"), result(text, "content_filter"),
  ]) {
    assert.throws(() => parseLibraryVisualResult(invalid, false), /library_visual_result_invalid/);
  }
  for (const incomplete of [{ prompt_tokens: 120 }, { completion_tokens: 20 }]) {
    assert.throws(() => parseLibraryVisualResult({ ...truncated, usage: incomplete }, false), /library_visual_usage_invalid/);
  }
});

test("rejects length-limited shot output even when it contains valid JSON", () => {
  const result = {
    usage: { prompt_tokens: 120, completion_tokens: 20 },
    choices: [{ finish_reason: "length", message: { content: JSON.stringify(shotFields) } }],
  };
  assert.throws(() => parseLibraryVisualResult(result, true), /library_visual_result_invalid/);
});

test("normalizes every supported shot fact and keeps false and zero", () => {
  assert.deepEqual(normalizeShotFacts({
    shot_size: " 特写 ", camera_motion: " 跟 ", subjects: [" 网球拍 "], actions: [" 挥拍 "],
    scene: " 室外球场 ", lighting: " 自然光 ", mood: [" 轻松 "], colors: [" 蓝色 "],
    season_holiday: [" 夏季 "], on_screen_text: [" 入口 "], product_visible: false, people_count: 0,
    quality_issues: [" 模糊 ", "水印", "模糊", "风噪", false, " 抖动 "], usability: 4,
    extra: "丢弃",
  }), {
    shot_size: "特写", camera_motion: "跟", subjects: ["网球拍"], actions: ["挥拍"],
    scene: "室外球场", lighting: "自然光", mood: ["轻松"], colors: ["蓝色"],
    season_holiday: ["夏季"], on_screen_text: ["入口"], product_visible: false, people_count: 0,
    quality_issues: ["模糊", "水印", "抖动"], usability: 4,
  });
});

test("drops invalid shot facts and caps valid people counts", () => {
  assert.deepEqual(normalizeShotFacts({
    shot_size: " 中近景 ", camera_motion: "俯拍", product_visible: "true", usability: 6,
    subjects: "网球拍", actions: [" ", null, 12], scene: " ", colors: [], quality_issues: ["收音差"],
    people_count: 28,
  }), { people_count: 20 });
  for (const people_count of [-1, 1.5, "3"]) {
    assert.equal(normalizeShotFacts({ people_count }), undefined);
  }
  for (const usability of [0, 5.1, 2.5, "5"]) {
    assert.equal(normalizeShotFacts({ usability }), undefined);
  }
  assert.deepEqual(normalizeShotFacts({ usability: 1 }), { usability: 1 });
  assert.deepEqual(normalizeShotFacts({ usability: 5 }), { usability: 5 });
  for (const value of [null, [], "特写", 3, new Date(0)]) {
    assert.equal(normalizeShotFacts(value), undefined);
  }
});

test("truncates shot strings by Unicode code point and counts only valid array items", () => {
  const longText = ` ${"🎬".repeat(41)} `;
  const items = [false, " ", longText, "甲", "乙", "丙", "丁", "戊", "己"];
  const shortList = ["🎬".repeat(12), "甲", "乙", "丙"];
  const subjectList = ["🎬".repeat(20), "甲", "乙", "丙", "丁", "戊"];
  assert.deepEqual(normalizeShotFacts({
    scene: longText, lighting: longText, subjects: items, actions: items, mood: items, colors: items,
    season_holiday: items, on_screen_text: items,
  }), {
    scene: "🎬".repeat(40), lighting: "🎬".repeat(20), subjects: subjectList, actions: subjectList,
    mood: shortList, colors: shortList, season_holiday: shortList,
    on_screen_text: ["🎬".repeat(40), "甲", "乙", "丙", "丁", "戊"],
  });
});

function parseShotResult(fields: unknown, usage: unknown = { prompt_tokens: 11, completion_tokens: 9 }) {
  return parseLibraryVisualResult({
    usage, choices: [{ finish_reason: "stop", message: { content: JSON.stringify(fields) } }],
  }, true);
}

test("shot output accepts fenced JSON and rejects malformed JSON inside a fence", () => {
  const parse = (content: string) => parseLibraryVisualResult({
    usage: { prompt_tokens: 11, completion_tokens: 9 },
    choices: [{ finish_reason: "stop", message: { content } }],
  }, true);
  const json = JSON.stringify(shotFields);
  for (const fence of ["```json", "```", "```JSON"]) {
    assert.equal(parse([fence, json, "```"].join("\n")).text, json);
  }
  assert.throws(() => parse("```json\n{\n```"), SyntaxError);
});

test("shot output keeps the original required strings and includes only known normalized fields", () => {
  const fields = { ...shotFields, description: " 蓝色球场 \n" };
  const result = parseShotResult({ ...fields, extra: "丢弃", facts: { camera_motion: " 固定 ", extra: "丢弃" } });
  assert.equal(result.text, JSON.stringify({ ...fields, facts: { camera_motion: "固定" } }));
  assert.deepEqual(result.usage, { prompt_tokens: 11, completion_tokens: 9 });
});

test("shot output accepts missing or entirely invalid facts", () => {
  for (const facts of [undefined, null, [], "中景", {}, { shot_size: "中近景", people_count: -1, extra: "丢弃" }]) {
    assert.equal(parseShotResult({ ...shotFields, facts }).text, JSON.stringify(shotFields));
  }
});

test("shot output requires all three nonempty strings and both usage counters", () => {
  for (const key of Object.keys(shotFields)) {
    const fields: Record<string, unknown> = { ...shotFields, facts: { shot_size: "中景" } };
    delete fields[key];
    assert.throws(() => parseShotResult(fields), /invalid_library_shot_response/, key);
    for (const invalid of [" \n ", 12]) {
      assert.throws(() => parseShotResult({ ...fields, [key]: invalid }), /invalid_library_shot_response/, key);
    }
  }
  for (const usage of [{ completion_tokens: 9 }, { prompt_tokens: 11 }, { prompt_tokens: 11, completion_tokens: -1 }]) {
    assert.throws(() => parseShotResult(shotFields, usage), /invalid_library_shot_response/);
  }
});

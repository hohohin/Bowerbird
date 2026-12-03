import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { ApiError } from "../_shared/errors.ts";
import {
  catalogue,
  discoveryResult,
  hasMatches,
  judgeInput,
  readJson,
  videoTextInput,
  videoTextResult,
} from "./protocol.ts";
import { handler } from "./index.ts";

const image = btoa(String.fromCharCode(255, 216, 255, 217));
const target = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";

Deno.test("video tags use only text, gate new work, replay the original result, and refund invalid usage", async () => {
  const env = {
    SUPABASE_URL: "https://video-db.test", SUPABASE_PUBLISHABLE_KEY: "fixture-public", SUPABASE_SECRET_KEY: "fixture-secret",
    BOWERBIRD_CLOUD_MOCK: "false", ARK_API_KEY: "fixture-ark", ARK_BASE_URL: "https://ark-video.test/api/v3",
    ARK_VIDEO_TEXT_TAG_MODEL: "fixture-text-model", ARK_LIBRARY_VISUAL_MODEL: "fixture-visual",
    VIDEO_TEXT_TAGGING_ENABLED: "false",
  };
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, Deno.env.get(name)]));
  for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
  const originalFetch = globalThis.fetch;
  const rows = new Map<string, Record<string, unknown>>();
  let pricingReady = false, providerCalls = 0, badUsage = false, finishes = 0;
  const rates = { input: 25600, cached: 5120, output: 86400 };
  const tally = { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 300 } };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
    status, headers: { "content-type": "application/json" },
  });
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.host === "video-db.test") {
      if (url.pathname === "/auth/v1/user") return json({ id: target, email: "fixture@example.test" });
      if (url.pathname === "/rest/v1/service_costs") {
        assertEquals(url.searchParams.get("service"), "eq.library_video_text_tags");
        return json([{ active: pricingReady, unit_cost: 1, pricing_version: 20261201,
          parameters: { pricing_ready: pricingReady, billing_mode: "actual_token_1_6x", rates_nano: rates } }]);
      }
      const body = await req.json();
      assertEquals(body.p_user_id, target);
      if (url.pathname.endsWith("/begin_video_text_tag_request")) {
        const existing = rows.get(body.p_key);
        if (existing) return json({ claimed: false, request: existing });
        if (!body.p_enabled || !pricingReady) {
          return json({ code: "P0001", details: body.p_enabled ? "price_unavailable" : "video_text_closed", message: "closed" }, 400);
        }
        assertEquals(body.p_expected_credits, 1);
        assertEquals(body.p_pricing_version, 20261201);
        const row = { id: body.p_key, status: "processing" };
        rows.set(body.p_key, row);
        return json({ claimed: true, request: row, provider_model: "frozen-model" });
      }
      if (url.pathname.endsWith("/finish_video_text_tag_request")) {
        finishes++;
        const row = { ...rows.get(body.p_request_id), status: body.p_status, result: body.p_result,
          actual_milli: body.p_status === "succeeded" ? 37 : null, provider_receipt: body.p_receipt };
        rows.set(body.p_request_id, row);
        return json(row);
      }
    }
    if (url.host === "ark-video.test") {
      providerCalls++;
      const body = await req.json();
      assertEquals(body.model, "fixture-text-model");
      assertEquals(body.max_tokens, 1200);
      assertEquals(body.response_format, { type: "json_object" });
      assertEquals(body.messages[0].content.map((part: {type:string}) => part.type), ["text"]);
      assertEquals(body.messages[0].content[0].text.includes("一段口播"), true);
      return json({ id: "fixture-result", model: "fixture-text-model", usage: badUsage ? { prompt_tokens: 2 } : tally,
        choices: [{ finish_reason: "stop", message: { content: '{"matched_label_ids":["poster"]}' } }] });
    }
    throw new Error("unexpected request " + url);
  };
  const call = (body: unknown, signedIn = true) => handler(new Request("https://test.invalid", {
    method: "POST", body: JSON.stringify(body), headers: signedIn ? { authorization: "Bearer fixture" } : {},
  }));
  const judge = { action: "video_text_judge", idempotency_key: "successful", sources: { transcript: "一段口播" },
    labels: [{ id: "poster", name: "海报", definition: "海报版式", enabled: true }], expected_credits: 1, pricing_version: 20261201 };
  const caps = { action: "video_text_capabilities" };
  try {
    assertEquals((await call(caps, false)).status, 401);
    assertEquals((await (await call(caps)).json()).available, false);
    assertEquals((await call(judge)).status, 503);
    Deno.env.set("VIDEO_TEXT_TAGGING_ENABLED", "true");
    assertEquals((await (await call(caps)).json()).available, false);
    assertEquals((await call(judge)).status, 503);
    pricingReady = true;
    assertEquals(await (await call(caps)).json(), {
      available: true, credits: 1, pricing_version: 20261201, billing_mode: "actual_token_1_6x", rates_nano: rates,
    });
    for (const invalid of [{ ...judge, video: {} }, { ...judge, sources: { transcript: "中".repeat(8001) } },
      { ...judge, labels: [{ ...judge.labels[0], image: "data:image/jpeg" }] },
      { ...judge, labels: [{ ...judge.labels[0], enabled: false }] }]) {
      assertEquals((await call(invalid)).status, 400);
    }
    assertEquals(providerCalls, 0);
    const result = { matched_label_ids: ["poster"], actual_milli: 37, usage: tally };
    assertEquals(await (await call(judge)).json(), result);
    Deno.env.set("VIDEO_TEXT_TAGGING_ENABLED", "false");
    assertEquals(await (await call(judge)).json(), result);
    assertEquals([providerCalls, finishes], [1, 1]);
    Deno.env.set("VIDEO_TEXT_TAGGING_ENABLED", "true");
    badUsage = true;
    assertEquals((await call({ ...judge, idempotency_key: "failed" })).status, 502);
    assertEquals(rows.get("failed")?.status, "failed");
    assertEquals((await call({ ...judge, idempotency_key: "failed" })).status, 422);
    assertEquals([providerCalls, finishes], [2, 2]);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});

Deno.test("video tag results accept fenced JSON and report malformed JSON as an upstream failure", () => {
  const expected = { matched_label_ids: ["poster"] };
  for (const fence of ["```json", "```", "```JSON"]) {
    assertEquals(videoTextResult([fence, JSON.stringify(expected), "```"].join("\n"), labels), expected);
  }
  const error = assertThrows(() => videoTextResult("```json\n{\n```", labels), ApiError);
  assertEquals(error.code, "upstream_failed");
});

Deno.test("video sources accept either current text or both, with a shared byte budget", () => {
  assertEquals(videoTextInput({ transcript: " 第一条 " }), { transcript: "第一条" });
  assertEquals(videoTextInput({ description: "球员挥拍" }), { description: "球员挥拍" });
  assertEquals(videoTextInput({ transcript: "球".repeat(4000), description: "拍".repeat(4000) }), {
    transcript: "球".repeat(4000), description: "拍".repeat(4000),
  });
  assertThrows(() => videoTextInput({ transcript: "球".repeat(4000), description: "拍".repeat(4001) }));
});

Deno.test("video sources reject missing text, media fields and non-text values", () => {
  for (const source of [{}, { transcript: " " }, { description: 123 }, { transcript: "示例", images: [] },
    { description: "示例", asset: { type: "image" } }, { description: "示例", video_url: "https://example.invalid/" }]) {
    assertThrows(() => videoTextInput(source));
  }
});

function input() {
  return {
    action: "judge",
    idempotency_key: "test",
    allow_discovery: true,
    images: [image],
    request: {
      model: "attacker-model",
      assets: { [target]: { type: "image", part: "image0" } },
      state: { target },
      questions: {
        labels: {
          criteria: {
            label_0: {
              name: "海报",
              description: "有层次的完整主题版式",
              positive_examples: [],
              negative_examples: [],
            },
            no_match: {},
          },
        },
      },
    },
  };
}
function response(p = 0.7) {
  return {
    answers: {
      labels: {
        type: "choice",
        confidence: 0.8,
        choice: p >= 0.5 ? "label_0" : "no_match",
        probabilities: { label_0: p, no_match: 1 - p },
      },
    },
  };
}
const labels = [{
  id: "poster",
  name: "海报",
  definition: "完整主题版式",
  enabled: true,
}];
Deno.test("Only bounded image choice requests are forwarded; model/instructions stay server-owned", () => {
  assertEquals(judgeInput(input()).request.model, "jev-latest");
  const bad = input();
  bad.request.assets[target].type = "url";
  assertThrows(() => judgeInput(bad));
  const extra = input();
  extra.images.push(image);
  assertThrows(() => judgeInput(extra));
  const negative = input();
  (negative.request.questions.labels.criteria.label_0
    .negative_examples as string[]).push(target);
  assertThrows(() => judgeInput(negative));
  assertThrows(() => catalogue([...labels, ...labels]));
});
Deno.test("Raw 42% includes exact threshold and ignores no_match winner, malformed probabilities never charge", () => {
  assertEquals(hasMatches(response(0.42), 1), true);
  assertEquals(hasMatches(response(0.41999), 1), false);
  assertEquals(hasMatches(response(0.30), 1), false);
  const bad = response();
  bad.answers.labels.probabilities.no_match = 0.5;
  assertThrows(() => hasMatches(bad, 1));
  const winner = response();
  winner.answers.labels.choice = "no_match";
  assertThrows(() => hasMatches(winner, 1));
});
Deno.test("Versioned matching keeps released 30% clients consistent with settlement", () => {
  const old = judgeInput(input());
  const current = judgeInput({ ...input(), matching_version: 8 });
  assertEquals(hasMatches(response(0.30), old.count, old.minProbability), true);
  assertEquals(hasMatches(response(0.29999), old.count, old.minProbability), false);
  assertEquals(hasMatches(response(0.41999), current.count, current.minProbability), false);
  assertEquals(hasMatches(response(0.42), current.count, current.minProbability), true);
  for (const version of [null, 7, 9, "8", 0.01]) assertThrows(() => judgeInput({ ...input(), matching_version: version }));
});
Deno.test("Cloud fallback validates reusable IDs, one new label + boundaries; unknown doesn't count", () => {
  assertEquals(
    discoveryResult('{"status":"matched","label_ids":["poster"]}', labels)
      .success,
    true,
  );
  assertEquals(
    discoveryResult('{"status":"undetermined"}', labels).success,
    false,
  );
  assertThrows(() =>
    discoveryResult('{"status":"matched","label_ids":["fake"]}', labels)
  );
  assertThrows(() =>
    discoveryResult('{"status":"matched","label_ids":["poster"]}', [{
      ...labels[0],
      enabled: false,
    }])
  );
  const v = {
    status: "new_label",
    label: {
      name: "界面",
      definition: "导航、按钮和输入组件组成的操作页面",
      exclusion: "普通海报不算",
      reason: "海报不覆盖可操作页面的组件结构",
    },
  };
  assertEquals(discoveryResult(JSON.stringify(v), labels).success, true);
  v.label.name = "海报";
  assertThrows(() => discoveryResult(JSON.stringify(v), labels));
  v.label.name = "界面";
  v.label.exclusion = "";
  assertThrows(() => discoveryResult(JSON.stringify(v), labels));
});
Deno.test("Streaming body limit works without content-length", async () => {
  await assertRejects(() =>
    readJson(
      new Request("https://local.test", {
        method: "POST",
        body: "x".repeat(24 * 1024 * 1024 + 1),
      }),
    )
  );
});

Deno.test("Authenticated synchronous proxy uses server secret, same-image free fallback, no queue/storage; failures refund", async () => {
  const fetch = globalThis.fetch;
  const vars = {
    SUPABASE_URL: "https://cloud.test",
    SUPABASE_PUBLISHABLE_KEY: "public-test",
    SUPABASE_SECRET_KEY: "secret-test",
    JEV_API_KEY: "jev-server-secret",
    JEV_CLASSIFICATION_COST_MICROS: "100",
    RATE_LIMIT_PER_USER_PER_MIN: "1",
    BOWERBIRD_CLOUD_MOCK: "false",
    ARK_API_KEY: "ark-test",
    ARK_VISION_MODEL: "vision-test",
    VIDEO_TEXT_TAGGING_ENABLED: "false",
  };
  const previous = Object.fromEntries(
    Object.keys(vars).map((k) => [k, Deno.env.get(k)]),
  );
  Object.entries(vars).forEach(([k, v]) => Deno.env.set(k, v));
  let upstreamCalls = 0, cloudCalls = 0, billingCalls = 0;
  let failed = false, matched = true;
  let probability: number | undefined;
  let limit: string | null = null;
  let row: any = { id: target, status: "judging" };
  const advances: any[] = [];
  const usages: any[] = [];
  let startAllowed = true, replayDiscovery = false, usageFailures = 0;
  let cloudText = '{"status":"matched","label_ids":["poster"]}';
  const json = (v: unknown, status = 200) =>
    new Response(JSON.stringify(v), {
      status,
      headers: { "content-type": "application/json" },
    });
  globalThis.fetch = async (resource, init) => {
    const req = new Request(resource, init), url = new URL(req.url);
    if (url.hostname === "cloud.test") {
      if (url.pathname === "/auth/v1/user") {
        return json({ id: target, email: "test@example.test" });
      }
      if (url.pathname === "/rest/v1/subscriptions") {
        return json({ tier: "free", status: "active" });
      }
      const rpc = url.pathname.split("/").at(-1), args = await req.json();
      billingCalls++;
      if (rpc === "cleanup_classification") return json(null);
      if (rpc === "ensure_daily_credits") return json([{ daily_balance: 30 }]);
      if (rpc === "begin_classification") {
        assertEquals(args.p_rate_limit, null);
        assertEquals(args.p_free_limit, null);
        if (limit) return json({code:"P0001",details:limit,message:"limit"},400);
        return json({ claimed: true, request: row });
      }
      if (rpc === "start_classification_usage") {
        assertEquals(args.p_provider, "ark");
        return startAllowed ? json(true) : json({message:"db unavailable"},500);
      }
      if (rpc === "record_classification_usage") {
        if (usageFailures-- > 0) return json({message:"db unavailable"},500);
        usages.push(args.p_usage);
        return json(null);
      }
      if (rpc === "advance_classification") {
        advances.push(args);
        if (args.p_action === "claim_discovery") {
          return json({ claimed: !replayDiscovery, request: row });
        }
        row = {
          ...row,
          judge_response: args.p_action === "await_discovery" ||
              args.p_action === "judge_done"
            ? args.p_response
            : row.judge_response,
          discovery_response: args.p_action === "discovery_done"
            ? args.p_response
            : row.discovery_response,
        };
        return json(row);
      }
      throw new Error(`unexpected RPC ${rpc}`);
    }
    if (url.hostname === "api.typesafe.ai") {
      upstreamCalls++;
      assertEquals(
        req.headers.get("authorization"),
        "Bearer jev-server-secret",
      );
      assertEquals(req.headers.get("typesafe-danger-zone-images"), "true");
      const form = await req.formData();
      assertEquals(form.get("image0") instanceof File, true);
      const raw = JSON.parse(await (form.get("request") as File).text());
      assertEquals(raw.model, "jev-latest");
      return failed
        ? json({ secret: "not exposed" }, 401)
        : json(response(probability ?? (matched ? 0.7 : 0.1)));
    }
    if (url.hostname === "ark.cn-beijing.volces.com") {
      cloudCalls++;
      return json({
        id: "chatcmpl-test", model: "resolved-model", created: 1792600000,
        usage: {prompt_tokens:1000,completion_tokens:200,total_tokens:1200,
          prompt_tokens_details:{cached_tokens:300},completion_tokens_details:{reasoning_tokens:50}},
        choices: [{
          message: { content: cloudText },
        }],
      });
    }
    throw new Error(`Unexpected external request ${url.hostname}`);
  };
  const call = (body: unknown, authenticated = true) =>
    handler(
      new Request("https://proxy.test", {
        method: "POST",
        headers: authenticated ? { authorization: "Bearer user-token" } : {},
        body: JSON.stringify(body),
      }),
    );
  try {
    assertEquals((await call(input(), false)).status, 401);
    assertEquals(upstreamCalls, 0);
    const closed = await call({ action: "video_text_capabilities" });
    assertEquals(await closed.json(), { available: false, credits: null, pricing_version: null, billing_mode: null, rates_nano: null });
    assertEquals((await call({
      action: "video_text_judge", idempotency_key: "video-v1", sources: { transcript: "测试口播" },
    })).status, 400);
    assertEquals((await call({
      action: "video_text_judge", idempotency_key: "video-v1", sources: { transcript: "测试口播" }, images: [image],
    })).status, 400);
    assertEquals([upstreamCalls, cloudCalls, billingCalls], [0, 0, 0]);
    const result = await call(input());
    assertEquals(result.status, 200);
    assertEquals((await result.json()).classification_id, target);
    assertEquals(advances.at(-1).p_success, true);
    matched = false;
    await call(input());
    assertEquals(advances.at(-1).p_action, "await_discovery");
    const discover = await call({
      action: "discover",
      classification_id: target,
      image,
      labels,
    });
    assertEquals(discover.status, 200);
    assertEquals(advances.at(-1).p_action, "discovery_done");
    assertEquals(advances.at(-1).p_success, true);
    assertEquals(cloudCalls, 1);
    assertEquals(usages[0], {response_id:"chatcmpl-test",model:"resolved-model",provider_created:1792600000,
      prompt_tokens:1000,completion_tokens:200,total_tokens:1200,cached_tokens:300,reasoning_tokens:50});
    const again = () => call({action:"discover",classification_id:target,image,labels});
    replayDiscovery = true;
    assertEquals((await again()).status,200);
    assertEquals(usages.length,1); assertEquals(cloudCalls,1);
    replayDiscovery = false; startAllowed = false;
    assertEquals((await again()).status,500); assertEquals(cloudCalls,1);
    startAllowed = true; usageFailures = 2; cloudText = "";
    assertEquals((await again()).status,502);
    assertEquals(cloudCalls,2); assertEquals(usages.length,2);
    assertEquals(advances.at(-1).p_action,"fail");
    cloudText = "invalid label JSON";
    assertEquals((await again()).status,502);
    assertEquals(usages.length,3); assertEquals(cloudCalls,3);
    cloudText = '{"status":"undetermined"}';
    assertEquals((await again()).status,200);
    assertEquals(usages.length,4); assertEquals(advances.at(-1).p_success,false);
    usageFailures = 3;
    assertEquals((await again()).status,500);
    assertEquals(cloudCalls,5); assertEquals(usages.length,4); // No inference retry on ledger outage.
    failed = true;
    const failure = await call(input());
    assertEquals(failure.status, 502);
    assertEquals(advances.at(-1).p_action, "fail");
    assertEquals((await failure.text()).includes("not exposed"), false);
    assertEquals(upstreamCalls, 3);
    failed = false;
    for (let i = 0; i < 12; i++) assertEquals((await call(input())).status, 200);
    assertEquals(upstreamCalls, 15); // Shared limit=1 never throttles classification.
    limit = "understand_daily_limit";
    const daily = await call(input());
    assertEquals(daily.status, 429);
    assertEquals(daily.headers.get("retry-after"), null);
    assertEquals((await daily.json()).error.retryable, false);
    assertEquals(upstreamCalls, 15); // Daily quota still blocks the supplier.
    limit = null;
    probability = 0.35;
    assertEquals((await call(input())).status, 200);
    assertEquals(advances.at(-1).p_action, "judge_done");
    assertEquals(advances.at(-1).p_success, true);
    assertEquals((await call({ ...input(), matching_version: 8 })).status, 200);
    assertEquals(advances.at(-1).p_action, "await_discovery");
    assertEquals(advances.at(-1).p_success, false);
  } finally {
    globalThis.fetch = fetch;
    Object.entries(previous).forEach(([k, v]) =>
      v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
    );
  }
});
